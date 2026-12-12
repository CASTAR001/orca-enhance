import { all, createLowlight } from 'lowlight'
import { parsePatch } from './patch.mjs'
import { createCodeScrollbar } from './code-scroll.mjs'
import { languageNames } from './code-languages.mjs'

const highlighter = createLowlight(all)
const newlines = /\r\n|\n|\r/
const maxHighlightedLength = 30_000
const maxNumberedLines = 2500

function highlightLines(source, language) {
  const plain = () => source.split(newlines).map(line => [{ text: line, classes: [] }])
  if (source.length > maxHighlightedLength || !highlighter.registered(language)) return plain()
  const lines = [[]]
  function collect(node, classes) {
    if (node.type === 'text') {
      const segments = node.value.split(newlines)
      segments.forEach((text, index) => {
        if (index) lines.push([])
        lines.at(-1).push({ text, classes })
      })
    } else {
      const combined = [...classes, ...(node.properties?.className ?? [])]
      node.children?.forEach(child => collect(child, combined))
    }
  }
  try {
    collect(highlighter.highlight(language, source), [])
    return lines
  } catch {
    return plain()
  }
}

const icons = {
  numbers: 'M2 2.5h1v3 M1.8 5.5h2.4 M1.7 9c.4-1.4 2.8-1.2 2.8.4 0 .9-1.7 1.8-2.6 3.1h2.8 M7 4h7 M7 8h7 M7 12h7',
  wrap: 'M2 3.5h12 M2 7.5h9.5a2.5 2.5 0 0 1 0 5h-4 M9.5 10.5l-2 2 2 2 M2 12.5h2.5',
  nowrap: 'M2 3.5h8 M2 8h12 M11.5 5.5 14 8l-2.5 2.5 M2 12.5h8',
  copy: 'M5.5 5.5h8v8h-8z M10.5 5.5v-3h-8v8h3',
  diff: 'M3 5.5h10 M8 1v9 M3 13.5h10'
}
function setIcon(button, name) { button.querySelector('path').setAttribute('d', icons[name]) }
function createButton(dom, name, title, pressed, activate) {
  const button = dom.createElement('button')
  button.type = 'button'
  button.dataset.action = name
  button.title = title
  button.setAttribute('aria-label', title)
  const svg = dom.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  const path = dom.createElementNS(svg.namespaceURI, 'path')
  svg.append(path)
  button.append(svg)
  setIcon(button, name)
  if (pressed !== undefined) button.setAttribute('aria-pressed', String(pressed))
  button.addEventListener('click', activate)
  return button
}

export function createCodeBlock(dom, { source, language, state, copyText, announce }) {
  const block = dom.createElement('section')
  block.className = 'code-block'
  const toolbar = dom.createElement('div')
  toolbar.className = 'code-toolbar'
  toolbar.setAttribute('role', 'group')
  toolbar.setAttribute('aria-label', '代码块操作')
  const label = dom.createElement('span')
  const normalizedLanguage = language.toLowerCase()
  label.textContent = (languageNames.get(normalizedLanguage) ?? language.slice(0, 40)) || 'Text'
  label.className = 'code-language'
  toolbar.append(label)

  const pre = dom.createElement('pre')
  pre.tabIndex = 0
  pre.setAttribute('aria-label', `${label.textContent} 代码`)
  const body = dom.createElement('code')
  pre.append(body)
  const controls = dom.createElement('div')
  controls.className = 'code-controls'
  toolbar.append(controls)
  const viewport = dom.createElement('div')
  viewport.className = 'code-viewport'
  viewport.append(pre)
  block.append(toolbar, viewport)
  const scroll = createCodeScrollbar(dom, block, viewport, pre)

  const tooManyLines = (source.match(/\r\n|\n|\r/g)?.length ?? 0) >= maxNumberedLines
  const patch = !tooManyLines && /^(diff|patch|udiff)$/.test(normalizedLanguage) && source.length <= 120_000 ? parsePatch(source) : undefined
  let fallback

  function appendLine(segments, coordinates, kind, parent = body) {
    const row = dom.createElement('span')
    row.className = 'code-line'
    if (kind) row.dataset.change = kind
    row.dataset.coordinates = coordinates ?? ''
    if (!segments.length || segments.every(segment => !segment.text)) row.append(dom.createElement('br'))
    for (const { text, classes } of segments) {
      if (!classes.length) {
        row.append(dom.createTextNode(text))
      } else {
        const token = dom.createElement('span')
        token.classList.add(...classes)
        token.textContent = text
        row.append(token)
      }
    }
    parent.append(row)
  }

  function draw() {
    body.replaceChildren()
    if (patch) {
      patch.hunks.forEach(rows => {
        const hunk = dom.createElement('span')
        hunk.className = 'code-hunk'
        body.append(hunk)
        const visible = state.review ? rows : rows.filter(row => row.kind !== 'delete')
        if (!visible.length) {
          const removed = dom.createElement('span')
          removed.className = 'code-removed'
          removed.textContent = '此片段已删除。'
          hunk.append(removed)
        }
        for (const row of visible) {
          const coordinates = state.review
            ? `${row.oldLine ?? '·'} ${row.newLine ?? '·'}`
            : row.newLine
          appendLine([{ text: row.text, classes: [] }], patch.numbered ? coordinates : '', state.review ? row.kind : undefined, hunk)
        }
      })
    } else if (tooManyLines) {
      body.textContent = source
    } else {
      state.highlighted ??= highlightLines(source, normalizedLanguage)
      state.highlighted.forEach((segments, index) => appendLine(segments, index + 1))
    }
  }

  function update() {
    block.toggleAttribute('data-wrap', state.wrap)
    block.toggleAttribute('data-lines', state.lines)
    pre.scrollTop = state.top
    pre.scrollLeft = state.left
    scroll.changed()
  }

  if (patch) {
    const diff = createButton(dom, 'diff', '切换修改后片段和逐行增删', state.review, () => {
      state.review = !state.review
      diff.setAttribute('aria-pressed', String(state.review))
      draw()
      update()
    })
    diff.setAttribute('aria-label', '显示逐行增删')
    controls.append(diff)
  }

  const lineNumbers = createButton(dom, 'numbers', '显示逻辑行号', state.lines, () => {
    state.lines = !state.lines
    lineNumbers.setAttribute('aria-pressed', String(state.lines))
    update()
  })
  lineNumbers.disabled = tooManyLines || Boolean(patch && !patch.numbered)
  if (lineNumbers.disabled) lineNumbers.title = patch && !patch.numbered ? '此片段没有文件行号' : '超长块使用纯文本视图'
  const wrap = createButton(dom, 'wrap', '自动换行', state.wrap, () => {
    state.wrap = !state.wrap
    wrap.setAttribute('aria-pressed', String(state.wrap))
    setIcon(wrap, state.wrap ? 'wrap' : 'nowrap')
    update()
  })
  setIcon(wrap, state.wrap ? 'wrap' : 'nowrap')
  const copy = createButton(dom, 'copy', '复制围栏原文', undefined, async () => {
    try {
      await copyText(source)
      fallback?.remove()
      fallback = undefined
      announce('已复制原文')
    } catch {
      fallback ??= dom.createElement('textarea')
      fallback.readOnly = true
      fallback.className = 'copy-fallback'
      fallback.setAttribute('aria-label', '围栏原文')
      fallback.value = source
      if (!fallback.parentElement) block.append(fallback)
      fallback.focus()
      fallback.select()
      announce('已选中原文，可用系统复制快捷键')
    }
  })
  controls.append(lineNumbers, wrap, copy)
  pre.addEventListener('scroll', () => {
    state.top = pre.scrollTop
    state.left = pre.scrollLeft
  }, { passive: true })
  draw()
  update()
  return { block, restoreScroll: update, dispose: () => scroll.dispose() }
}
