import assert from 'node:assert/strict'
import { resolveObjectURL } from 'node:buffer'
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

test('leaves HTML inert, provides an external image link and preserves formulas and tables', () => {
  const source = '<script>alert(1)</script>\n\n[无效](javascript:alert) [文件](relative.md) ![海](https://example.com/image.png) $x_1$\n\n|列|值|\n|-|-|\n|甲|乙|'
  const { article } = openDocument(source)
  assert.equal(article.querySelector('script,img'), null)
  assert.equal(article.querySelectorAll('a').length, 1)
  assert.equal(article.querySelector('a').getAttribute('href'), 'https://example.com/image.png')
  assert.match(article.textContent, /<script>alert\(1\)<\/script>/)
  assert.equal(article.querySelector('.math-source').textContent, 'x_1')
  assert.equal(article.querySelector('tbody td').textContent, '甲')
})

function pick(article, files, index = 0) {
  article.querySelectorAll('button.pick-image')[index].click()
  const picker = article.querySelector('input[type=file]')
  Object.defineProperty(picker, 'files', { value: files, configurable: true })
  picker.dispatchEvent(new article.ownerDocument.defaultView.Event('change'))
}

const png = name => new File(['fixture'], name, { type: 'image/png' })

test('inline and reference images use inert data, preserve alt, title and enclosing links', () => {
  const url = 'data:image/png;base64,iVBORw0KGgo='
  const { article } = openDocument(`[![预览](${url} "标题")](https://example.org) ![引用][photo]\n\n[photo]: ${url}`)
  const [first, second] = article.querySelectorAll('img')
  assert.equal(first.getAttribute('src'), url)
  assert.equal(first.alt, '预览')
  assert.equal(first.title, '标题')
  assert.equal(second.alt, '引用')
  assert.equal(first.parentElement.closest('a').getAttribute('href'), 'https://example.org/')
  assert.equal(article.querySelector('input'), null)
  first.dispatchEvent(new article.ownerDocument.defaultView.Event('error'))
  assert.equal(article.querySelectorAll('img').length, 1)
  assert.match(article.textContent, /图片 · 预览/)
})

test('a single explicit selection fills matching slots and drops object URLs on disposal', () => {
  const notices = []
  const { article, dispose } = openDocument(
    '![图](./a/%E5%9B%BE%201.png?v=1) ![引用][img]\n\n[img]: <a/图 1.png>\n\n![空格](a/图 2.png)\n\n[说明](./e%CC%81.png)',
    { announce: message => notices.push(message) })
  assert.equal(article.querySelectorAll('.pick-image').length, 4)
  assert.equal(article.querySelector('img'), null)
  pick(article, [png('图 1.png'), png('图 2.png'), png('é.png'), png('other.png')])
  const images = [...article.querySelectorAll('img')]
  assert.equal(images.length, 4)
  assert.equal(notices.length, 1)
  assert.equal(images[0].src, images[1].src)
  assert.equal(new Set(images.map(img => img.src)).size, 3)
  assert.equal(article.querySelector('.pick-image'), null)
  for (const img of images) assert.ok(resolveObjectURL(img.src))
  dispose()
  for (const img of images) assert.equal(resolveObjectURL(img.src), undefined)
})

test('do not guess between identical names or attach local files to another document', () => {
  const source = '![甲](a/test.png) ![乙](b/test.png)'
  const first = openDocument(source)
  const second = openDocument(source)
  const { article } = first
  pick(article, [png('test.png'), png('test.png')])
  assert.equal(article.querySelector('img'), null)
  pick(article, [png('test.png')], 1)
  assert.equal(article.querySelectorAll('img').length, 1)
  assert.equal(article.querySelector('img').alt, '乙')
  assert.equal(second.article.querySelector('img'), null)
  first.dispose()
  pick(article, [png('test.png')])
  assert.equal(article.querySelectorAll('img').length, 1)
  second.dispose()
})

test('a broken local image can be reselected and its previous blob is revoked', () => {
  const { article, dispose } = openDocument('![照片](img.png)')
  pick(article, [new File(['text'], 'img.png', { type: 'text/html' })])
  assert.equal(article.querySelector('img'), null)
  pick(article, [png('img.png')])
  const img = article.querySelector('img')
  img.dispatchEvent(new article.ownerDocument.defaultView.Event('error'))
  assert.ok(article.querySelector('.pick-image'))
  pick(article, [png('img.png')])
  assert.equal(resolveObjectURL(img.src), undefined)
  assert.ok(article.querySelector('img'))
  dispose()
})

test('never request outside images and keep nested image actions out of links', () => {
  const { article } = openDocument(
    '[![预览](pic.png)](https://example.com/docs) [![图](https://example.org/p.png)](https://example.org/full)')
  assert.equal(article.querySelector('a button, a a, img'), null)
  assert.ok(article.querySelector('.pick-image'))
  assert.deepEqual([...article.querySelectorAll('a')].map(a => a.getAttribute('href')),
    ['https://example.com/docs', 'https://example.org/p.png', 'https://example.org/full'])
})

test('raw HTML, code, escaped syntax, unsupported schemes and SVG remain inert', () => {
  const source = [
    '<img src="a.png" onerror="alert(1)">', '`![x](a.png)`', '\\![x](a b.png)',
    '![x](javascript:alert)', '![x](//example.com/x.png)', '![x](blob:untrusted.png)',
    '![x](https://demo:fixture@example.org/x.png)', '![x](data:image/svg+xml;base64,AA==)',
    '![x](data:text/html;base64,AA==)', '![x](file:///example/a.png)'
  ]
  const { article } = openDocument(source.join('\n\n'))
  assert.equal(article.querySelector('img, a, button, input, script, svg'), null)
  assert.ok(article.querySelector('code'))
  assert.match(article.textContent, /<img src=/)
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
