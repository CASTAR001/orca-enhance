import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseHTML } from 'linkedom'
import activate from '../src/image-worker.mjs'
import { loadLocalImages } from '../src/auto-images.mjs'
import { renderDocument } from '../src/document.mjs'

const png = Buffer.from('89504e470d0a1a0a', 'hex')
const entry = { id: 'synthetic-editor', surface: 'editor', contributionId: 'markdown' }

async function fixture(t, source) {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'reader-local-'))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const root = join(scratch, 'workspace')
  const docs = join(root, 'docs')
  await mkdir(docs, { recursive: true })
  const file = join(docs, 'guide.md')
  await writeFile(file, source)
  const handlers = new Map()
  const active = { id: 'a', hostId: 'local', kind: 'folder', path: root }
  const state = { workspaceId: 'a', displayName: 'same', branch: '' }
  const controller = new AbortController()
  const fills = []
  const calls = []
  const host = {
    async call(name) {
      if (name === 'workspace.readContext') return { ...state }
      if (name === 'workspace.list') return { workspaces: [active] }
      throw Error('Unexpected host access')
    }
  }
  activate({ host, panels: { handle: (name, fn) => handlers.set(name, fn) } })
  const frame = {
    host: { call: async () => ({ displayName: state.displayName, branch: state.branch }) },
    plugin: {
      async request(name, input, { signal }) {
        calls.push(name)
        return handlers.get(name)(input, { panel: entry, signal })
      }
    }
  }
  async function run(refs, text = source) {
    const paths = new Map(refs.map(ref => [ref, ref]))
    await loadLocalImages(frame, text, paths, (...v) => fills.push(v), controller.signal)
    return fills
  }
  return { scratch, root, docs, file, run, frame, active, state, fills, calls, controller, handlers, host }
}

test('matches by actual document contents and directory, with CRLF, BOM, Unicode and same basenames', async t => {
  const text = '![图](../%E5%9B%BE%201.png)\n\n![另一个](<图 1.png>)\n'
  const fx = await fixture(t, '\uFEFF' + text.replaceAll('\n', '\r\n'))
  await writeFile(join(fx.root, '图 1.png'), png)
  await writeFile(join(fx.docs, '图 1.png'), Buffer.concat([png, Buffer.of(1)]))
  const result = await fx.run(['../%E5%9B%BE%201.png', '图 1.png'], text)
  assert.deepEqual(result.map(([, blob]) => blob.size), [8, 9])
})

test('multiple parts reassemble exactly and never expose unrelated document text in the request', async t => {
  const fx = await fixture(t, 'unrelated prose\n\n![x][a]\n\n[a]: image.png')
  const bytes = Buffer.concat([png, Buffer.alloc(1048576, 17)])
  await writeFile(join(fx.docs, 'image.png'), bytes)
  const request = fx.frame.plugin.request
  fx.frame.plugin.request = async (...args) => {
    assert.doesNotMatch(JSON.stringify(args[1]), /unrelated prose/)
    return request(...args)
  }
  const [[, image]] = await fx.run(['image.png'])
  assert.equal(image.type, 'image/png')
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes)
  assert.deepEqual(fx.calls, ['images.locate', 'images.read', 'images.read', 'images.read'])
})

test('refuses missing and duplicated sources, other hosts, and unsaved changes', async t => {
  const source = '![x](a.png)'
  const fx = await fixture(t, source)
  await writeFile(join(fx.docs, 'a.png'), png)
  await fx.run(['a.png'], '![y](a.png)')
  fx.active.hostId = 'ssh:example'
  await fx.run(['a.png'])
  fx.active.hostId = 'local'
  await writeFile(join(fx.root, 'duplicate.markdown'), source)
  await fx.run(['a.png'])
  assert.deepEqual(fx.fills, [])
  assert.equal(fx.calls.filter(name => name === 'images.read').length, 0)
})

test('does not read outside the root, through links, hidden files, URLs, or disguised non-images', async t => {
  const refs = ['../../out.png', '%2e%2e/%2e%2e/out.png', '.private.png', 'fake.png',
    'https://example.invalid/url.png', 'C:/docs/path.png', 'sub/link.png', 'other.png', 'url.png']
  const fx = await fixture(t, refs.slice(0, 7).map(ref => '![x](' + ref + ')').join(' '))
  await writeFile(join(fx.scratch, 'out.png'), png)
  await writeFile(join(fx.docs, '.private.png'), png)
  await writeFile(join(fx.docs, 'fake.png'), '<html>not an image</html>')
  await writeFile(join(fx.docs, 'other.png'), png)
  await writeFile(join(fx.docs, 'url.png'), png)
  await writeFile(join(fx.scratch, 'link.png'), png)
  await symlink(fx.scratch, join(fx.docs, 'sub'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.deepEqual(await fx.run(refs), [])
})

test('retries once if the editor arrives before a workspace switch, even with identical display names', async t => {
  const fx = await fixture(t, '![x](a.png)')
  await writeFile(join(fx.docs, 'a.png'), png)
  const call = fx.host.call
  let first = true
  fx.host.call = async (name, ...args) => {
    if (name === 'workspace.readContext' && first) {
      first = false
      return { ...fx.state, workspaceId: 'old' }
    }
    return call(name, ...args)
  }
  await fx.run(['a.png'])
  assert.deepEqual(fx.calls, ['images.locate', 'images.locate', 'images.read'])
  assert.equal(fx.fills.length, 1)
})

test('checks the originating panel and the workspace id, including a change during a read', async t => {
  const fx = await fixture(t, '![x](a.png)')
  await writeFile(join(fx.docs, 'a.png'), png)
  const request = fx.frame.plugin.request
  let checked = false
  fx.frame.plugin.request = async (...args) => {
    if (args[0] === 'images.read') {
      checked = true
      const signal = fx.controller.signal
      const other = { ...entry, id: 'unrelated-editor' }
      assert.equal(await fx.handlers.get(args[0])(args[1], { panel: other, signal }), null)
      fx.state.workspaceId = 'b'
    }
    return request(...args)
  }
  await fx.run(['a.png'])
  assert.ok(checked)
  assert.deepEqual(fx.fills, [])
})

test('refuses a partial match when the source scan exhausts its budget', async t => {
  const fx = await fixture(t, '![x](a.png)')
  await writeFile(join(fx.docs, 'a.png'), png)
  for (let n = 0; n < 25; n++) {
    await writeFile(join(fx.docs, 'sibling-' + n + '.md'), '![y](a.png)')
  }
  await fx.run(['a.png'])
  assert.deepEqual(fx.calls, ['images.locate'])
  assert.deepEqual(fx.fills, [])
})

test('a changed source or aborted render cannot receive late results', async t => {
  const source = '![x](a.png)'
  const fx = await fixture(t, source)
  await writeFile(join(fx.docs, 'a.png'), png)
  const request = fx.frame.plugin.request
  fx.frame.plugin.request = async (...args) => {
    if (args[0] === 'images.read') await writeFile(fx.file, 'edited')
    return request(...args)
  }
  assert.deepEqual(await fx.run(['a.png']), [])
  await writeFile(fx.file, source)
  fx.frame.plugin.request = async (...args) => {
    const value = await request(...args)
    if (args[0] === 'images.read') fx.controller.abort()
    return value
  }
  assert.deepEqual(await fx.run(['a.png']), [])
})

test('no worker access for plain text, external URLs, absolute paths, inline data or code', () => {
  const { document } = parseHTML('<html><body></body></html>')
  let calls = 0
  const view = renderDocument(document, 'Plain ![x](https://example.invalid/a.png) ![y](/a.png) ![z](data:image/png;base64,AA==) ' +
    '\x60![z](a.png)\x60', { loadImages: async () => { calls++ } })
  assert.equal(calls, 0)
  view.dispose()
})

test('skips private-prefixed entries in the optional build', async t => {
  const fx = await fixture(t, '![x](private-assets/a.png) ![y](PRIVATE_photo.png)')
  await mkdir(join(fx.docs, 'private-assets'))
  await writeFile(join(fx.docs, 'private-assets/a.png'), png)
  await writeFile(join(fx.docs, 'PRIVATE_photo.png'), png)
  assert.deepEqual(await fx.run(['private-assets/a.png', 'PRIVATE_photo.png']), [])
})
