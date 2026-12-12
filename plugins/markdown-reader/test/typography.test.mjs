import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { createTypography, fontRanges, fontStacks, localSource } from '../src/typography.mjs'

test('declares exactly the six font settings that the reader can apply', async () => {
  const manifest = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  assert.deepEqual(manifest.contributes.settings.filter(setting => !['outerLight', 'outerDark'].includes(setting.key)).map(setting => setting.key), Object.keys(fontRanges))
  const { text, code } = fontStacks(new Set(Object.keys(fontRanges)))
  assert.match(text, /^orca-reader-textDigits, orca-reader-textZh, orca-reader-zhFallback, orca-reader-textEn,/)
  assert.match(code, /^orca-reader-codeZh, orca-reader-zhFallback, orca-reader-codeEn,/)
  assert.equal(fontRanges.textDigits, 'U+0030-0039')
  assert.match(fontRanges.zhFallback, /U\+30000-3347F/)
})

test('uses platform face names and escapes every user-supplied name inside local()', () => {
  assert.match(localSource('PingFang SC', 0), /^local\("PingFangSC-Regular"\)/)
  assert.match(localSource('PingFang SC', 1), /^local\("PingFangSC-Semibold"\)/)
  assert.match(localSource('Microsoft YaHei', 1), /local\("Microsoft YaHei Bold"\)/)
  assert.doesNotMatch(localSource('a"); url(https://example.com)', 0), /url\(/)
})

test('falls back when a face is missing and discards stale async font changes', async () => {
  const fontSet = new Set()
  const styles = new Map()
  let finishSlow
  const slow = new Promise(resolve => { finishSlow = resolve })
  class FontFace {
    constructor(family, source, options) { Object.assign(this, { family, source, options }) }
    async load() {
      if (this.source.includes('Slow')) await slow
      if (this.source.includes('Missing') || this.options.weight !== '400' || this.options.style !== 'normal') throw new Error('not installed')
      return this
    }
  }
  const apply = createTypography({ fontSet, style: { setProperty: (name, value) => styles.set(name, value) }, FontFace })
  const initial = { textDigits: 'Available', codeZh: 'Missing' }
  assert.deepEqual(await apply(initial), ['Missing'])
  assert.equal(fontSet.size, 1)
  assert.match(styles.get('--reader-text-font'), /^orca-reader-textDigits,/)
  assert.doesNotMatch(styles.get('--reader-code-font'), /codeZh/)

  const pending = apply({ textEn: 'Slow' })
  await apply(initial)
  finishSlow()
  await pending
  assert.match(styles.get('--reader-text-font'), /^orca-reader-textDigits,/)

  await apply({})
  assert.equal(fontSet.size, 0)
  assert.equal(styles.get('--reader-text-font'), 'var(--orca-font-sans, system-ui)')
})
