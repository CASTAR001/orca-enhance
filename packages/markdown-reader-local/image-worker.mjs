// Optional desktop build. All paths are relative to a verified local workspace.
// The editor never supplies a root, absolute filename or arbitrary read command.
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const skip = new Set(['node_modules', 'vendor', 'build', 'dist', 'out', 'target',
  'appdata', 'library', 'system volume information', 'venv', '__pycache__'])
const chunkSize = 480 * 1024 // JSON answers are capped at 1 MiB, including base64 overhead.
const maxImage = 8 * 1024 * 1024
const maxTotal = 24 * 1024 * 1024

function allowed(name) {
  return name && !name.startsWith('.') && !/^private[-_]/i.test(name) && !skip.has(name.toLowerCase()) &&
    !/[:\x00-\x1f\x7f]|[. ]$/.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)
}

function samePath(left, right) {
  return relative(left.normalize('NFC'), right.normalize('NFC')) === ''
}

async function workspace(host, signal, active) {
  const { workspaces } = await host.call('workspace.list', undefined, { signal })
  const w = workspaces.find(item => item.id === active.workspaceId)
  if (!w || (w.hostId !== 'local' && !(w.hostId === null && w.kind === 'folder')) ||
      !isAbsolute(w.path) || /^[\\/]{2}/.test(w.path)) return
  const root = resolve(w.path)
  if (root === parse(root).root || samePath(root, homedir()) || samePath(root, dirname(homedir())) ||
      !samePath(root, await realpath(root))) return
  if (root.slice(parse(root).root.length).split(sep).some(name => name.startsWith('.'))) return
  return { root, id: w.id }
}

// Check every component, including junctions, before opening. Pin the final
// inode for the read and refuse links or a replacement during a transfer.
async function regular(root, file) {
  const rel = relative(root, file)
  if (isAbsolute(rel) || !rel || !rel.split(sep).every(allowed)) return
  let cursor = root
  let info
  for (const part of rel.split(sep)) {
    cursor = join(cursor, part)
    info = await lstat(cursor)
    if (info.isSymbolicLink()) return
  }
  if (!info.isFile() || info.nlink !== 1 || !samePath(file, await realpath(file))) return
  return info
}

function unchanged(a, b) {
  return b.isFile() && b.nlink === 1 && a.ino === b.ino && a.dev === b.dev &&
    a.size === b.size && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs
}

async function read(file, info, offset, length) {
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!unchanged(info, await fd.stat())) return
    const bytes = Buffer.alloc(length)
    const result = await fd.read(bytes, 0, length, offset)
    if (result.bytesRead === length && unchanged(info, await fd.stat())) return bytes
  } finally { await fd.close() }
}

async function locate(root, { digest, size, lines }, signal) {
  const dirs = [root]
  const deadline = Date.now() + 2200
  let entries = 0, candidates = 0, bytes = 0, match
  for (const dir of dirs) {
    if (!samePath(dir, await realpath(dir))) return
    for await (const entry of await opendir(dir)) {
      if (signal.aborted || ++entries > 12000 || Date.now() > deadline) return
      if (!allowed(entry.name) || entry.isSymbolicLink()) continue
      const file = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (dirs.length >= 512) return
        dirs.push(file)
        continue
      }
      if (!entry.isFile() || !/\.(md|markdown)$/i.test(entry.name)) continue
      const stat = await lstat(file)
      if (![size, size + 3, size + lines, size + lines + 3].includes(stat.size)) continue
      const info = await regular(root, file)
      if (!info || !unchanged(stat, info)) continue
      if (++candidates > 24 || (bytes += info.size) > 4 * 1024 * 1024) return
      const raw = await read(file, info, 0, info.size)
      if (!raw) return
      const text = raw.toString('utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
      if (createHash('sha256').update(text).digest('hex') !== digest) continue
      if (match) return // Even identical documents may have different images.
      match = { file, info, text }
    }
  }
  return match
}

function declared(text, ref) {
  // Never treat a basename buried inside a longer URL as a local path.
  for (let at = text.indexOf(ref); at >= 0; at = text.indexOf(ref, at + ref.length)) {
    const before = text.slice(Math.max(0, at - 128), at)
    if (/(?:\]\(|\]:)\s*<?$/.test(before) && /^(?:[?#>\s)]|$)/.test(text.slice(at + ref.length, at + ref.length + 1))) return true
  }
  return false
}

function imagePath(root, doc, ref) {
  if (typeof ref !== 'string' || ref.length < 5 || ref.length > 512 || /[?#\r\n]/.test(ref) ||
      !declared(doc.text, ref)) return
  let path
  try { path = decodeURIComponent(ref).replaceAll('\\', '/') } catch { return }
  if (/^[\\/]|[:?#\x00-\x1f\x7f]/.test(path) || !/\.(png|jpe?g|gif|webp|avif)$/i.test(path)) return
  if (!path.split('/').every(part => part === '.' || part === '..' || allowed(part))) return
  const file = resolve(dirname(doc.file), path)
  const rel = relative(root, file)
  if (!isAbsolute(rel) && rel.split(sep).every(allowed)) return file
}

function mime(bytes) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg'
  if (/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'image/gif'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (/^ftypavi[fs]$/.test(bytes.toString('latin1', 4, 12))) return 'image/avif'
}

export default function activate(orca) {
  const sessions = new Map()
  const { host } = orca
  orca.panels.handle('images.locate', async (query, { panel, signal }) => {
    if (panel.surface !== 'editor' || panel.contributionId !== 'markdown') return null
    sessions.delete(panel.id)
    if (!/^[a-f0-9]{64}$/.test(query?.digest) || !Number.isSafeInteger(query.size) ||
        query.size < 1 || query.size > 1400000 || !Number.isSafeInteger(query.lines) ||
        query.lines < 0 || query.lines > query.size || !Array.isArray(query.refs) ||
        !query.refs.length || query.refs.length > 40) return null
    try {
      // When switching workspaces the editor may arrive before the focus update.
      // Check the actual ID twice before any directory access, even for two
      // folders sharing the same display name. Never keep polling in background.
      const current = () => host.call('workspace.readContext', undefined, { signal })
      const first = await current()
      await wait(180, undefined, { signal })
      const active = await current()
      if (!active?.workspaceId || first?.workspaceId !== active.workspaceId ||
          active.displayName !== query.displayName || active.branch !== query.branch) return { retry: true }
      const ws = await workspace(host, signal, active)
      if (!ws) return null
      const doc = await locate(ws.root, query, signal)
      if (signal.aborted) return null
      if (!doc) await wait(220, undefined, { signal })
      if ((await current())?.workspaceId !== ws.id) return { retry: true }
      if (!doc || signal.aborted) return null
      const files = query.refs.map(ref => imagePath(ws.root, doc, ref))
      const token = randomUUID()
      if (sessions.size >= 16) sessions.delete(sessions.keys().next().value)
      sessions.set(panel.id, { ...ws, token, files, document: doc.file, info: doc.info, used: 0 })
      setTimeout(() => {
        if (sessions.get(panel.id)?.token === token) sessions.delete(panel.id)
      }, 30000).unref()
      return { token }
    } catch { return null }
  })

  orca.panels.handle('images.read', async (query, { panel, signal }) => {
    const session = sessions.get(panel.id)
    if (panel.surface !== 'editor' || !session || session.token !== query?.token ||
        !Number.isInteger(query.index) || !Number.isInteger(query.offset)) return null
    const { index, offset } = query
    const file = session.files[index]
    if (!file || offset < 0 || offset % chunkSize) return null
    try {
      if ((await host.call('workspace.readContext', undefined, { signal }))?.workspaceId !== session.id) return null
      if (!unchanged(session.info, await lstat(session.document))) return null
      const info = await regular(session.root, file)
      if (!info || info.size > maxImage || info.size <= offset) return null
      if (offset && (session.last?.file !== file || session.last.next !== offset || !unchanged(session.last.info, info))) return null
      const length = Math.min(chunkSize, info.size - offset)
      if ((session.used += length) > maxTotal) return null
      const bytes = await read(file, info, offset, length)
      if (!bytes || signal.aborted || sessions.get(panel.id) !== session) return null
      const type = offset ? session.last?.type : mime(bytes)
      if (!type || (await host.call('workspace.readContext', undefined, { signal }))?.workspaceId !== session.id) return null
      const next = offset + length
      session.last = { file, info, next, type }
      if (next === info.size) session.files[index] = null
      return { type, done: next === info.size, data: bytes.toString('base64') }
    } catch { return null }
  })
}
