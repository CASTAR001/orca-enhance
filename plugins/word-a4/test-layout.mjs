// Optional browser check with an isolated headless page. Both the shipping editor and
// the optional upstream baseline get the same local bytes and document session.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ZipWriter, Uint8ArrayWriter, TextReader } from '@zip.js/zip.js'

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const rel = 'http://schemas.openxmlformats.org/package/2006/relationships'
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
async function fixture(shape) {
  const para = text => '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>'
  const rows = Array.from({ length: 115 }, (_, i) => para('段落 ' + (i + 1) + ' — A4 分页与正文顺序测试。')).join('')
  const table = '<w:tbl><w:tblGrid><w:gridCol w:w="2400"/></w:tblGrid><w:tr><w:tc>' + para('TABLE-CELL') + '</w:tc></w:tr></w:tbl>'
  const picture = '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="609600" cy="304800"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="pixel"/></pic:blipFill><pic:spPr><a:xfrm><a:ext cx="609600" cy="304800"/></a:xfrm><a:prstGeom prst="rect"/></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
  const sizes = { portrait: '<w:pgSz w:w="11906" w:h="16838"/>', landscape: '<w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>', unspecified: '' }
  const parts = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="'+rel+'"><Relationship Id="doc" Type="'+office+'/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/_rels/document.xml.rels': '<Relationships xmlns="'+rel+'"><Relationship Id="pixel" Type="'+office+'/image" Target="media/pixel.png"/></Relationships>',
    'word/document.xml': '<w:document xmlns:w="'+word+'" xmlns:r="'+office+'"><w:body>'+table+picture+rows+'<w:sectPr>'+sizes[shape]+'<w:pgMar w:top="1000" w:bottom="1000" w:left="1000" w:right="1000"/></w:sectPr></w:body></w:document>'
  }
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, level: 0 })
  for (const [name, data] of Object.entries(parts)) await zip.add(name, new TextReader(data))
  const { Uint8ArrayReader } = await import('@zip.js/zip.js')
  await zip.add('word/media/pixel.png', new Uint8ArrayReader(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=','base64')))
  return Buffer.from(await zip.close()).toString('base64')
}

export async function run({ page, input, task }) {
  const dir = join(import.meta.dirname, '../../packages/word-a4')
  const bodies = Object.fromEntries(await Promise.all(['index.html','viewer.js','viewer.css'].map(async name => [name, await readFile(join(dir,name))])))
  if (input?.original) bodies['original.html'] = await readFile(input.original)
  const docs = Object.fromEntries(await Promise.all(['portrait','landscape','unspecified'].map(async key => [key, await fixture(key)])))
  await page.addInitScript(docs => {
    const bytes = Uint8Array.from(atob(docs[location.hash.slice(1)] || docs.portrait), c => c.charCodeAt(0)).buffer
    window.orca = { document: { session: async ({decode}) => ({value: decode({ kind:'bytes',bytes }), onReplace() {}, dispose() {} }) } }
  }, docs)
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.host !== 'orca-test.invalid') return route.abort()
    const name = url.pathname.slice(1)
    if (!bodies[name]) return route.abort()
    const csp = name === 'original.html' ? "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:" : "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' data: blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    return route.fulfill({body:bodies[name],contentType:name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'text/html',headers:{'Content-Security-Policy':csp}})
  })
  const result = []
  if (bodies['original.html']) {
    await page.goto('https://orca-test.invalid/original.html#portrait')
    await page.locator('section.docx').first().waitFor()
    result.push({ original: await page.locator('section.docx').evaluateAll(nodes => nodes.map(n=>[n.offsetWidth,n.offsetHeight])) })
  }
  for (const shape of ['portrait','landscape','unspecified']) {
    await page.goto('about:blank')
    await page.goto('https://orca-test.invalid/index.html#'+shape)
    await page.locator('.docx-page[data-state=done]').first().waitFor({timeout:15000})
    for (const width of [1050,420]) {
      await page.setViewportSize({width,height:820})
      const pages = page.locator('.docx-page')
      await pages.last().scrollIntoViewIfNeeded()
      await page.waitForFunction(()=>document.querySelector('.docx-page:last-child')?.dataset.state==='done')
      await pages.first().scrollIntoViewIfNeeded()
      const sample=await page.evaluate(()=>{
        const nodes=[...document.querySelectorAll('.docx-page')]
        return { count:nodes.length, pages:nodes.map(p=>[p.offsetWidth,p.offsetHeight]), display:nodes[0].getBoundingClientRect().width,
          viewport:document.querySelector('#viewport').clientWidth, image:[...nodes[0].querySelectorAll('img')].map(im=>[im.naturalWidth,im.getBoundingClientRect().width,im.getBoundingClientRect().height]),
          start:nodes[0].innerText.includes('TABLE-CELL'), end:nodes.at(-1).innerText.includes('115') }
      })
      assert.ok(sample.start && sample.end && sample.count>1,JSON.stringify(sample))
      const [w,h]=shape==='landscape'?[1123,794]:[794,1123]
      assert.ok(sample.pages.every(([a,b])=>Math.abs(a-w)<=1 && Math.abs(b-h)<=1))
      assert.ok(sample.display<=sample.viewport && sample.image.some(([natural,w,h])=>natural>0 && Math.abs(w/h-2)<0.04),JSON.stringify(sample))
      result.push({shape,width,count:sample.count,paper:sample.pages[0],display:Math.round(sample.display)})
      if (shape === 'portrait' && width === 420) {
        await page.getByRole('button', {name:'100%'}).click()
        assert.equal(Math.round(await pages.first().evaluate(p => p.getBoundingClientRect().width)),w)
        await page.getByRole('button', {name:'适合宽度'}).click()
        if (input?.capture) {
          const screenshot = join(task.artifacts,'word-a4.png')
          await page.locator('#viewport').evaluate(p => { p.scrollTop = 0 })
          await page.screenshot({path:screenshot})
          result.push({screenshot})
        }
      }
    }
  }
  return result
}
