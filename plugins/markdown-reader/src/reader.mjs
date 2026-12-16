import { renderDocument, webUrl } from './document.mjs'
import { createTypography } from './typography.mjs'
import { loadLocalImages } from './auto-images.mjs'

const host = window.orca
const typographyStyle = document.body.style
const reader = document.getElementById('reader')
const article = document.getElementById('document')
const notice = document.getElementById('notice')
const maxDocumentLength = 350_000
let lastVersion
let blocks = new Map()
let tables = new Map()
let noticeTimer
let disposeDocument = () => {}

function announce(message) {
  notice.hidden = false
  notice.textContent = message
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { notice.hidden = true }, 4500)
}

function showMessage(message) {
  disposeDocument()
  disposeDocument = () => {}
  const paragraph = document.createElement('p')
  paragraph.textContent = message
  article.replaceChildren(paragraph)
}

function receiveDocument({ content, version }) {
  if (version === lastVersion) return
  lastVersion = version
  if (content?.kind !== 'text' || typeof content.text !== 'string') {
    blocks.clear()
    tables.clear()
    showMessage('此文件请使用 Orca 原生视图打开。')
    return
  }
  if (content.text.length > maxDocumentLength) {
    blocks.clear()
    tables.clear()
    showMessage('文档超过增强阅读的长度上限。请切回 Orca 原生视图。')
    return
  }
  const position = reader.scrollTop
  const result = renderDocument(document, content.text, {
    previousBlocks: blocks, previousTables: tables,
    loadImages: typeof __LOCAL_IMAGES__ !== 'undefined' && __LOCAL_IMAGES__ ? loadLocalImages.bind(null, host) : undefined,
    copyText: value => navigator.clipboard.writeText(value),
    announce
  })
  disposeDocument()
  article.replaceChildren(result.fragment)
  disposeDocument = result.dispose
  blocks = result.blocks
  tables = result.tables
  reader.scrollTop = position
  for (const restore of result.restoreScroll) restore()
}

async function activateLink(event) {
  const link = event.target.closest?.('a[href]')
  if (!link || !article.contains(link)) return
  event.preventDefault()
  const href = link.getAttribute('href')
  if (href.startsWith('#')) {
    const target = document.getElementById(decodeURIComponent(href.slice(1)))
    if (target) {
      target.focus({ preventScroll: true })
      target.scrollIntoView({ block: 'nearest' })
    }
    return
  }
  const url = webUrl(href)
  if (!url) return
  try {
    await host.shell.openExternal(url.href)
  } catch {
    announce('Orca 无法打开此链接')
  }
}

function applyEditorFont(typography) {
  if (typeof typography?.cssFontFamily === 'string' && typography.cssFontFamily) {
    typographyStyle.setProperty('--reader-editor-font', typography.cssFontFamily)
  }
  if (Number.isFinite(typography?.fontSize) && typography.fontSize >= 8 && typography.fontSize <= 72) {
    typographyStyle.setProperty('--reader-code-size', `${typography.fontSize}px`)
  }
}

if (host?.document?.onDidChange) {
  article.addEventListener('click', activateLink)
  article.addEventListener('auxclick', event => {
    if (event.button === 1) activateLink(event)
  })
  host.document.onDidChange(snapshot => {
    try { receiveDocument(snapshot) }
    catch { showMessage('增强阅读无法显示此文件。请切回 Orca 原生视图。') }
  })

  if (host.host.has('editor.readTypography')) {
    host.host.call('editor.readTypography').then(applyEditorFont).catch(() => {})
    host.on('editor.typography.changed', applyEditorFont)
  }
  if (host.settings?.get && document.fonts && window.FontFace) {
    const setFonts = createTypography({ fontSet: document.fonts, style: typographyStyle, FontFace: window.FontFace })
    let request = 0
    const refreshFonts = async () => {
      const current = ++request
      try {
        const settings = await host.settings.get()
        if (current !== request) return
        for (const key of ['outerLight', 'outerDark']) {
          const color = settings[key]
          if (/^#[0-9a-f]{6}$/i.test(color)) typographyStyle.setProperty('--' + key, color)
          else typographyStyle.removeProperty('--' + key)
        }
        const missing = await setFonts(settings)
        if (current === request && missing?.length) announce(`本机未找到字体，已回退：${[...new Set(missing)].join('、')}`)
      } catch {
        announce('无法读取增强阅读的字体设置')
      }
    }
    refreshFonts()
    host.settings.onDidChange?.(refreshFonts)
    window.addEventListener('focus', refreshFonts)
  }
} else {
  showMessage('请从 Orca 的 Markdown 文件标签打开增强阅读。')
}
window.addEventListener('pagehide', () => disposeDocument(), { once: true })
