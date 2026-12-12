// Run with an isolated headless page against a built reader. Sample painted pixels so an
// opaque document or table header cannot hide the page color unnoticed.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const sample = [
  '# 账户与额度', '',
  '选定账户后，可以分别查看各服务商的额度窗口。', '',
  '| 账户 | 额度窗口 |', '| --- | --- |',
  '| MiMo 个人 Token Plan | 本期剩余额度 |', '| Kimi Code | 五小时与七天窗口 |',
  '| MiniMax | 文本套餐的本期与周额度 |', '',
  '```js', 'const account = "示例账户";', 'const retries = 120;', '```', '',
  '原因有四：', '',
  '1. **结构性失真已被官方与本项目双双证伪**：', '',
  '   - Orca 核心维护者在 PR 中说明了保存窗口记录的时机。', '',
  '   同一编号下的第二段仍应与第一段的文字对齐。', '',
  '2. 高度脆弱，违背长期有效的目标。', '',
  '跨位数编号：', '', '99. 继续', '100. 下一项', '',
  '普通项目与待办：', '', '- 普通项目', '- [ ] 待办'
].join('\n')

async function checkListLayout(page, width) {
  await page.setViewportSize({ width, height: 550 })
  const rows = await page.evaluate(() => {
    const root = document.querySelector('#document')
    const [numbered, continued] = root.querySelectorAll(':scope > ol')
    const bullets = root.querySelector(':scope > ul')
    const left = el => el.getBoundingClientRect().left
    const x = left(numbered.previousElementSibling)
    const canvas = document.createElement('canvas').getContext('2d')
    function markerStart(list, marker) {
      const item = list.lastElementChild
      const font = getComputedStyle(item, '::marker')
      canvas.font = font.fontSize + ' ' + font.fontFamily
      return left(item) - canvas.measureText(marker + '. ').width - x
    }
    return {
      firstNumber: markerStart(numbered, '2'), wideNumber: markerStart(continued, '100'),
      nested: left(numbered.querySelector('ul > li')) - left(numbered.firstElementChild),
      paragraph: left(numbered.firstElementChild.lastElementChild) - left(numbered.firstElementChild.firstElementChild),
      checkbox: left(bullets.querySelector('input')) - x,
      overflow: root.scrollWidth - root.clientWidth
    }
  })
  for (const key of ['firstNumber', 'wideNumber', 'checkbox'])
    assert.ok(Math.abs(rows[key]) <= 4, key + ' offset ' + rows[key])
  assert.ok(rows.nested > 0)
  assert.equal(rows.paragraph, 0)
  assert.equal(rows.overflow, 0)
  return rows
}

async function checkCodeFonts(page, { western, chinese }) {
  const session = await page.context().newCDPSession(page)
  try {
    await session.send('DOM.enable')
    await session.send('CSS.enable')
    const { root } = await session.send('DOM.getDocument')
    const sampled = {}
    // The quoted string contains two ASCII quotes and four Chinese characters.
    for (const [selector, expected] of [
      ['.code-language', [western]], ['.hljs-keyword', [western]],
      ['.hljs-number', [western]], ['.hljs-string', [western, chinese]]
    ]) {
      const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector })
      assert.ok(nodeId, selector)
      const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId })
      sampled[selector] = fonts.filter(f => f.glyphCount > 0).map(f => f.familyName)
      assert.deepEqual(new Set(sampled[selector]), new Set(expected), selector)
      if (selector === '.hljs-string' && western !== chinese) {
        assert.equal(fonts.find(f => f.familyName === western)?.glyphCount, 2, selector)
        assert.equal(fonts.find(f => f.familyName === chinese)?.glyphCount, 4, selector)
      }
    }
    return sampled
  } finally {
    await session.detach()
  }
}

export async function run({ page, input, task }) {
  const dir = input.packageDir || join(import.meta.dirname, '../../../packages/markdown-reader')
  const manifest = JSON.parse(await readFile(join(dir, 'orca-plugin.json'), 'utf8'))
  const settings = Object.fromEntries(manifest.contributes.settings.map(s => [s.key, s.default]))
  const canvas = (settings.outerLight || '#e8e8e8').toLowerCase()
  const paper = (input.paper || '#ffffff').toLowerCase()
  assert.notEqual(canvas, paper, 'use distinguishable test colors')
  const files = new Map(await Promise.all(['index.html', 'reader.css', 'reader.js'].map(async name =>
    [name, await readFile(join(dir, name))])))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    const name = url.pathname.slice(1)
    if (url.hostname !== 'reader.invalid' || !files.has(name)) return route.abort()
    const contentType = { 'index.html': 'text/html', 'reader.css': 'text/css', 'reader.js': 'text/javascript' }[name]
    return route.fulfill({ body: files.get(name), contentType: contentType + '; charset=utf-8' })
  })
  await page.addInitScript(({ settings, sample, paper }) => {
    window.orca = {
      document: { onDidChange(fn) {
        let version = 0
        window.showTestDocument = text => fn({ version: ++version, content: { kind: 'text', text } })
        window.showTestDocument(sample)
      } },
      settings: { async get() { return settings } },
      host: { has() { return false } }
    }
    document.addEventListener('DOMContentLoaded', () => {
      const root = document.documentElement
      root.classList.add('light')
      root.style.setProperty('--orca-background', paper)
      root.style.setProperty('--orca-card', paper)
      root.style.setProperty('--orca-muted', '#e8e8e8')
      root.style.setProperty('--orca-foreground', '#493a30')
    })
  }, { settings, sample, paper })
  await page.setViewportSize({ width: 900, height: 550 })
  await page.goto('https://reader.invalid/index.html')
  await page.locator('.code-line').first().waitFor()
  // The plugin loads local faces before registering them with document.fonts.
  await page.waitForFunction(() => document.body.style.getPropertyValue('--reader-code-font'))
  await page.evaluate(() => document.fonts.ready)
  const codeFonts = input.expectedCodeFamilies && await checkCodeFonts(page, input.expectedCodeFamilies)
  const points = await page.evaluate(() => {
    function point(selector, xFraction, yFraction) {
      const r = document.querySelector(selector).getBoundingClientRect()
      return [Math.floor(r.left + r.width * xFraction), Math.floor(r.top + r.height * yFraction)]
    }
    return {
      margin: [4, 25], center: point('#document', .5, .02),
      heading: point('h1', .98, .5), paragraph: point('p', .98, .5),
      header: point('th', .92, .25), cell: point('td', .92, .25),
      toolbar: point('.code-toolbar', .5, .5), code: point('.code-block pre', .85, .5)
    }
  })
  const png = await page.screenshot({ path: join(task.artifacts, 'markdown.png'), scale: 'css' })
  const sampled = await page.evaluate(async ({ png, points }) => {
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0))
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
    const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d')
    ctx.drawImage(image, 0, 0)
    return Object.fromEntries(Object.entries(points).map(([key, [x, y]]) => {
      const rgb = ctx.getImageData(x, y, 1, 1).data.slice(0, 3)
      return [key, '#' + Array.from(rgb, n => n.toString(16).padStart(2, '0')).join('')]
    }))
  }, { png: png.toString('base64'), points })
  for (const [name, value] of Object.entries(sampled))
    assert.equal(value, ['code', 'toolbar'].includes(name) ? paper : canvas, name)
  const lists = {}
  for (const width of [360, 900]) lists[width] = await checkListLayout(page, width)
  if (input.previewMarkdown) {
    const source = await readFile(input.previewMarkdown, 'utf8')
    await page.evaluate(text => window.showTestDocument(text), source)
    await page.locator('#document h3').first().evaluate(el => el.scrollIntoView())
    await page.screenshot({ path: join(task.artifacts, 'list-preview.png') })
  }
  return { version: manifest.version, sampled, codeFonts, lists }
}
