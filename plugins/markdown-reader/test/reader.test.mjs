import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseHTML } from 'linkedom'
import { renderDocument } from '../src/document.mjs'
import { parsePatch } from '../src/patch.mjs'

function openDocument(source, options) {
  const { document } = parseHTML('<html><body><article></article></body></html>')
  const article = document.querySelector('article')
  const view = renderDocument(document, source, options)
  article.append(view.fragment)
  return { article, ...view }
}

test('renders Chinese emphasis, retains authored labels, and keeps Chinese punctuation outside a bare link', () => {
  const source = '海**「你好」**边。 [用户教程](https://example.com/guide)\n\nhttps://example.com/path，继续。'
  const { article } = openDocument(source)
  assert.equal(article.querySelector('strong').textContent, '「你好」')
  const [authored, bare] = article.querySelectorAll('a')
  assert.equal(authored.textContent, '用户教程')
  assert.equal(bare.getAttribute('href'), 'https://example.com/path')
  assert.equal(bare.textContent, 'example.com · path')
  assert.match(bare.parentElement.textContent, /，继续。$/u)
})

test('routes local anchors, repeat references and circular footnotes to stable targets', () => {
  const source = '# 中文标题\n\n[标题](#中文标题) A[^b] B[^a] C[^B]\n\n[^a]: 第二条[^b]\n\n[^b]: 第一条[^a]'
  const { article } = openDocument(source)
  const heading = article.querySelector('h1')
  assert.equal(decodeURIComponent(article.querySelector('a').getAttribute('href')), `#${heading.id}`)
  assert.match(article.querySelector('#reader-note-1').textContent, /第一条/u)
  assert.match(article.querySelector('#reader-note-2').textContent, /第二条/u)
  assert.equal(article.querySelectorAll('#reader-note-1 .footnote-returns a').length, 3)
  assert.equal(article.querySelectorAll('#reader-note-2 .footnote-returns a').length, 2)
})

test('handles Markdown as text and leaves formulas and relative resources to the native view', () => {
  const source = '<script>alert(1)</script>\n\n[无效](javascript:alert) [文件](relative.md) ![海](https://example.com/image.png) $x_1$\n\n|列|值|\n|-|-|\n|甲|乙|'
  const { article } = openDocument(source)
  assert.equal(article.querySelector('script,a,img'), null)
  assert.match(article.textContent, /<script>alert\(1\)<\/script>/)
  assert.equal(article.querySelector('.math-source').textContent, 'x_1')
  assert.equal(article.querySelector('tbody td').textContent, '甲')
})

test('keeps unchanged fence settings on a new document version and copies untouched patch text', async () => {
  const patch = '--- a/notes.md\r\n+++ b/notes.md\r\n@@ -1 +1 @@\r\n-旧\r\n+新'
  const source = '```diff\r\n' + patch + '\r\n```'
  const copies = []
  const options = { copyText: value => copies.push(value), announce: () => {} }
  const first = openDocument(source, options)
  assert.equal(first.article.querySelector('pre').textContent, '新')
  const button = first.article.querySelector('[aria-label="显示逐行增删"]')
  button.click()
  assert.equal(first.article.querySelector('[data-change="delete"]').textContent, '旧')
  const second = openDocument('更新。\n\n' + source, { ...options, previousBlocks: first.blocks })
  assert.equal(second.article.querySelector('[aria-label="显示逐行增删"]').getAttribute('aria-pressed'), 'true')
  second.article.querySelector('button[title="复制围栏原文"]').click()
  assert.deepEqual(copies, [patch])
})

test('handles deleted hunks, unnumbered patches and incomplete patches consistently', () => {
  const deleted = openDocument('```diff\n@@ -3 +0,0 @@\n-旧\n```')
  assert.equal(deleted.article.querySelector('.code-removed').textContent, '此片段已删除。')
  assert.equal(parsePatch('-旧\n+新').numbered, false)
  assert.equal(parsePatch('@@ -3 +2 @@\n-旧'), undefined)
  const truncated = openDocument('```diff\n@@ -3 +2 @@\n-旧\n```')
  assert.equal(truncated.article.querySelector('[aria-label="显示逐行增删"]'), null)
})

test('icon controls preserve accessible actions, wrapping state, and original copy across re-renders', () => {
  const copies = []
  const source = '```js\nconst 中文 = 123;\n```'
  const first = openDocument(source, { copyText: value => copies.push(value), announce() {} })
  const controls = [...first.article.querySelectorAll('.code-controls button')]
  assert.equal(controls.length, 3)
  for (const button of controls) {
    assert.equal(button.textContent, '')
    assert.ok(button.getAttribute('aria-label'))
    assert.ok(button.querySelector('svg[aria-hidden="true"] path'))
  }
  const wrap = first.article.querySelector('[data-action="wrap"]')
  const wrappedIcon = wrap.querySelector('path').getAttribute('d')
  wrap.click()
  assert.notEqual(wrap.querySelector('path').getAttribute('d'), wrappedIcon)
  first.article.querySelector('[data-action="numbers"]').click()
  const next = openDocument('新段落\n\n' + source, { previousBlocks: first.blocks,
    copyText: value => copies.push(value), announce() {} })
  assert.equal(next.article.querySelector('[data-action="wrap"]').getAttribute('aria-pressed'), 'false')
  assert.equal(next.article.querySelector('[data-action="numbers"]').getAttribute('aria-pressed'), 'true')
  next.article.querySelector('[data-action="copy"]').click()
  assert.deepEqual(copies, ['const 中文 = 123;'])
  first.dispose(); next.dispose()
})

test('recognizes OpenCodex language labels and highlights Rust, Swift, Dart and C++ fences', () => {
  for (const [tag, label, code] of [
    ['rs', 'Rust', 'fn main() { let count = 42; }'],
    ['swift', 'Swift', 'let count = 42'],
    ['dart', 'Dart', 'void main() { final count = 42; }'],
    ['cpp', 'C++', 'int main() { return 42; }']
  ]) {
    const { article, dispose } = openDocument('```' + tag + '\n' + code + '\n```')
    assert.equal(article.querySelector('.code-language').textContent, label)
    assert.ok(article.querySelector('[class^="hljs-"]'))
    dispose()
  }
})

test('uses a fixed column count, resizes adjacent columns and restores each table on live update', () => {
  const first = '|账户|窗口|来源|\n|-|-|-|\n|甲|7 天|服务商|额外|\n|乙|'
  const source = first + '\n\n' + first
  const view = openDocument(source)
  const [table, other] = view.article.querySelectorAll('table')
  table.getBoundingClientRect = () => ({ width: 600 })
  const divider = table.querySelector('[role="separator"]')
  const widths = t => [...t.querySelectorAll('col')].map(c => Number.parseFloat(c.style.width))
  assert.deepEqual([...table.querySelectorAll('tbody tr')].map(r => r.children.length), [3, 3])
  const before = widths(table)
  const event = new table.ownerDocument.defaultView.Event('keydown', { cancelable: true })
  event.key = 'ArrowRight'
  divider.dispatchEvent(event)
  const after = widths(table)
  assert.ok(after[0] > before[0] && after[1] < before[1])
  assert.equal(after[2], before[2])
  assert.deepEqual(widths(other), before)
  const updated = openDocument('说明\n\n' + source, { previousTables: view.tables })
  assert.deepEqual(widths(updated.article.querySelector('table')), after)
})
