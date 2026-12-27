import { test } from 'node:test'
import assert from 'node:assert/strict'
import { desktopCliCandidates } from '../lib/open-plugin-panel.mjs'

test('Mac Electron helper and Bun resolve the same bundled CLI in an arbitrary signed installation', () => {
  const root = '/lab with space/Orca.app/Contents'
  const bin = root + '/Resources/bin/orca'
  const mac = (execPath, resourcesPath) => desktopCliCandidates({ platform: 'darwin', execPath, resourcesPath })
  const helper = root + '/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper'
  assert.deepEqual(mac(helper, root + '/Resources'), [bin])
  assert.deepEqual(mac(helper), [bin])
  assert.deepEqual(mac(root + '/MacOS/Orca'), [bin])
  assert.deepEqual(mac(root + '/Resources/runtime/bun-aot/orca-runtime'), [bin])
  assert.deepEqual(mac('/usr/bin/node', 'relative'), [])
  assert.deepEqual(mac('/project/runtime/bun-aot/orca-runtime'), [])
})

test('Windows executable and Bun never search the project or PATH', () => {
  const win = execPath => desktopCliCandidates({ platform: 'win32', execPath })
  const cli = 'C:\\Orca\\resources\\bin\\orca.exe'
  assert.deepEqual(win('C:\\Orca\\Orca.exe'), [cli])
  assert.deepEqual(win('C:\\Orca\\resources\\runtime\\bun-aot\\orca-runtime.exe'), [cli])
  assert.deepEqual(win('C:\\project\\node.exe'), [])
  assert.deepEqual(win('orca.exe'), [])
})
