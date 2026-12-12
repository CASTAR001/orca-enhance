// Character ranges and local face names adapted from bilingual-fonts 24fab24.
const digits = 'U+0030-0039'
const western = 'U+0020-007E,U+00A0-00B6,U+00B8-024F,U+0300-036F,U+1D00-1DBF,U+1E00-1EFF,U+2010-2013,U+2020-2025,U+20AC,U+2C60-2C7F,U+A720-A7FF,U+AB30-AB6F,U+FB00-FB06'
const chinese = 'U+00B7,U+2014,U+2018-2019,U+201C-201D,U+2026,U+2E80-2FDF,U+2FF0-303F,U+3100-312F,U+31A0-31BF,U+31C0-31EF,U+3400-4DBF,U+4E00-9FFF,U+F900-FAFF,U+FE10-FE19,U+FE30-FE4F,U+FF01-FF60,U+FFE0-FFE6,U+16FE0-16FFF,U+20000-2FA1F,U+30000-3347F'
export const fontRanges = Object.freeze({ textZh: chinese, textEn: western, textDigits: digits, codeZh: chinese, codeEn: western, zhFallback: chinese })

const variants = [
  { weight: '400', style: 'normal', suffixes: ['Regular', 'Roman', 'Book'] },
  { weight: '700', style: 'normal', suffixes: ['Bold', 'Semibold'] },
  { weight: '400', style: 'italic', suffixes: ['Italic', 'Oblique'] },
  { weight: '700', style: 'italic', suffixes: ['Bold Italic', 'Bold Oblique'] }
]
const namedFaces = new Map(Object.entries({
  'PingFang SC': ['PingFangSC-Regular', 'PingFangSC-Semibold'],
  'Hiragino Sans GB': ['HiraginoSansGB-W3', 'HiraginoSansGB-W6'],
  'Kaiti SC': ['STKaitiSC-Regular', 'STKaitiSC-Bold']
}))
const aliases = new Map(Object.keys(fontRanges).map(key => [key, `orca-reader-${key}`]))

function cssString(value) {
  return `"${value.replace(/[^\p{L}\p{N} ._-]/gu, character => `\\${character.codePointAt(0).toString(16)} `)}"`
}

export function localSource(name, index) {
  const { style, suffixes } = variants[index]
  const faces = []
  const mapped = namedFaces.get(name)?.[index]
  if (mapped) faces.push(mapped)
  const regional = /^([A-Za-z]+) (SC|TC|HK)$/.exec(name)
  if (regional && index < 2) faces.push(`ST${regional[1]}-${regional[2]}-${suffixes[0]}`)
  const compact = name.replaceAll(' ', '')
  const axis = style === 'italic' ? 'Italic' : 'Roman'
  for (const suffix of suffixes) {
    const joined = suffix.replaceAll(' ', '')
    faces.push(`${name} ${suffix}`, `${compact}-${joined}`, `${compact}${axis}-${joined}`, `${name.replaceAll(' ', '-')}-${suffix.replaceAll(' ', '-')}`)
  }
  if (!index) faces.push(name)
  return [...new Set(faces)].map(face => `local(${cssString(face)})`).join(', ')
}

function readSetting(settings, key) {
  const value = settings[key]
  return typeof value === 'string' && value.length <= 128 ? value.trim() : ''
}

export function fontStacks(available) {
  const makeStack = (roles, fallback) => [...roles.filter(key => available.has(key)).map(key => aliases.get(key)), fallback].join(', ')
  return {
    text: makeStack(['textDigits', 'textZh', 'zhFallback', 'textEn'], 'var(--orca-font-sans, system-ui)'),
    code: makeStack(['codeZh', 'zhFallback', 'codeEn'], 'var(--reader-editor-font, var(--orca-font-mono, monospace))')
  }
}

export function createTypography({ fontSet, style, FontFace }) {
  let active = []
  let revision = 0
  let previous

  async function loadRole(key, name) {
    const faces = await Promise.all(variants.map(async ({ weight, style }, index) => {
      try {
        return await new FontFace(aliases.get(key), localSource(name, index), { weight, style, unicodeRange: fontRanges[key] }).load()
      } catch {
        return undefined
      }
    }))
    return { key, name, faces: faces.filter(Boolean) }
  }

  return async settings => {
    const choices = Object.keys(fontRanges).map(key => [key, readSetting(settings, key)])
    const fingerprint = JSON.stringify(choices)
    const current = ++revision
    if (previous === fingerprint) return
    const chosen = await Promise.all(choices.filter(([, name]) => name).map(([key, name]) => loadRole(key, name)))
    if (revision !== current) return

    for (const face of active) fontSet.delete(face)
    active = chosen.flatMap(({ faces }) => faces)
    for (const face of active) fontSet.add(face)
    previous = fingerprint
    const available = new Set(chosen.filter(({ faces }) => faces.length).map(({ key }) => key))
    const { text, code } = fontStacks(available)
    style.setProperty('--reader-text-font', text)
    style.setProperty('--reader-code-font', code)
    style.setProperty('--reader-text-numbers', available.has('textDigits') ? 'lining-nums tabular-nums' : 'normal')
    return chosen.filter(({ faces }) => !faces.length).map(({ name }) => name)
  }
}
