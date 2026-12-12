import { renderDocx } from 'ooxml-pages/docx'
import { a4Copy } from './page-size.mjs'
import 'ooxml-pages/docx.css'
import './viewer.css'

const viewport = document.querySelector('#viewport'), paper = document.querySelector('#paper')
const status = document.querySelector('#status'), fit = document.querySelector('#fit'), actual = document.querySelector('#actual')
let job, view, fitWidth = true, widest = 0

function resize() {
  if (!widest) return
  const available = Math.max(1, viewport.clientWidth - 24)
  paper.style.zoom = fitWidth ? Math.min(1, available / widest) : 1
  fit.setAttribute('aria-pressed', String(fitWidth))
  actual.setAttribute('aria-pressed', String(!fitWidth))
}
fit.onclick = () => { fitWidth = true; resize() }
actual.onclick = () => { fitWidth = false; resize() }
new ResizeObserver(resize).observe(viewport)
function release() {
  job?.abort()
  view?.destroy()
  view = null
  widest = 0
  paper.replaceChildren()
}

async function show(content) {
  release()
  job = new AbortController()
  const { signal } = job
  const host = document.createElement('div')
  paper.append(host)
  viewport.scrollTop = viewport.scrollLeft = 0
  status.textContent = '正在按 A4 分页…'
  try {
    const blob = await a4Copy(content?.bytes, signal)
    signal.throwIfAborted()
    const rendered = await renderDocx(blob, host, { root: viewport, onProgress: () => signal.throwIfAborted() })
    if (signal.aborted) { rendered.destroy(); return }
    view = rendered
    widest = rendered.layout.pages.reduce((w, page) => Math.max(w, page.width), 0)
    resize()
    status.textContent = 'A4 · ' + view.pages.length + ' 页'
  } catch (error) {
    if (!signal.aborted) { host.remove(); status.textContent = '无法显示 A4 预览。' + (error.message || '') }
  }
}
const session = await window.orca.document.session({ decode: content => content, encode: content => content })
session.onReplace(content => { void show(content) })
window.addEventListener('pagehide', () => { release(); session.dispose() }, { once: true })
void show(session.value)
