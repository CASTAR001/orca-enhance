import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, posix, win32 } from 'node:path'
import { directoryKey } from './identity.mjs'

export const codexThreadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
export const sessionId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,180}$/.test(id)
const snapshotName = /^(?:\d{16}|\d{20})-[a-f0-9-]{36}\.json$/

export function snapshotDirectory(store, harness, cwd, id) {
  if (!isAbsolute(store)) throw Error('Use an absolute path to a private metrics directory.')
  if (harness === 'codex') {
    if (typeof id !== 'string' || !codexThreadId.test(id)) return
    return join(store, createHash('sha256').update(JSON.stringify(['codex', id.toLowerCase()])).digest('hex'))
  }
  if (harness !== 'antigravity' || !sessionId(id) || typeof cwd !== 'string' || (!posix.isAbsolute(cwd) && !win32.isAbsolute(cwd))) return
  const canonical = directoryKey(cwd)
  const key = createHash('sha256').update(JSON.stringify(['antigravity', canonical, id])).digest('hex')
  return join(store, key)
}

export function privateDirectory(path) {
  const st = lstatSync(path)
  return st.isDirectory() && (process.platform === 'win32' || ((st.mode & 0o077) === 0 && st.uid === process.getuid()))
}

function snapshots(dir) {
  try { return readdirSync(dir).filter(name => snapshotName.test(name)).sort().reverse() }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

export function readExport(store, dir) {
  if (!dir) return null
  try {
    if (!privateDirectory(store) || !privateDirectory(dir)) return null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  // A concurrent publication can remove the previous name between listing and opening.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [name] = snapshots(dir)
    if (!name) return null
    try {
      const file = join(dir, name)
      const st = lstatSync(file)
      if (!st.isFile() || st.size > 4096 || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) return null
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      if (error instanceof SyntaxError) return null
      if (error.code !== 'ENOENT') throw error
    }
  }
  return null
}

export function prepareExportStore(store) {
  if (!isAbsolute(store)) throw Error('Use an absolute path to a private metrics directory.')
  mkdirSync(store, { recursive: true, mode: 0o700 })
  if (!privateDirectory(store)) throw Error('Use a dedicated private metrics directory.')
}

export function writeExport(store, dir, order, value) {
  prepareExportStore(store)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!privateDirectory(dir))
    throw Error('The session metrics directory must be private.')
  const name = order + '-' + randomUUID()
  const tmp = join(dir, name + '.tmp')
  writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
  try { renameSync(tmp, join(dir, name + '.json')) }
  catch (error) { unlinkSync(tmp); throw error }
  // Separate immutable names keep overlapping callbacks from overwriting a newer observation.
  for (const old of snapshots(dir).slice(1)) {
    try { unlinkSync(join(dir, old)) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return true
}
