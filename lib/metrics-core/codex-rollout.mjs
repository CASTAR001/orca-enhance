import { closeSync, constants, lstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute, join, relative, sep, toNamespacedPath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { insideHome } from './local-entries.mjs'

const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const createdAt = id => parseInt(id.replaceAll('-', '').slice(0, 12), 16)

// Older stores and retained prefixes can be addressed directly, without listing sessions.
export function rolloutPaths(home, id, rollout = id) {
  if (!v7.test(rollout) || !v7.test(id)) return []
  const date = new Date(createdAt(rollout))
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
  const suffix = rollout === id ? id : id + '_' + rollout
  const names = [local, date].map(d => {
    const ts = d.toISOString().slice(0, 19)
    return join(home, 'sessions', ...ts.slice(0, 10).split('-'), 'rollout-' + ts.replaceAll(':', '-') + '-' + suffix + '.jsonl')
  })
  return [...new Set(names)]
}

const statOf = path => lstatSync(path, { throwIfNoEntry: false })

function usesWal(index) {
  const fd = openSync(index, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
  try {
    const versions = Buffer.alloc(2)
    return readSync(fd, versions, 0, 2, 18) === 2 && versions[0] === 2 && versions[1] === 2
  } finally { closeSync(fd) }
}

// A revert keeps the thread ID and the obsolete files. Only the committed pointer
// identifies the winning file, including when two reverts race or span midnight.
export function currentRollout(home, id) {
  if (!v7.test(id) || !home || !isAbsolute(home)) return { files: [] }
  id = id.toLowerCase()
  const index = join(home, 'state_5.sqlite')
  const signals = [index, index + '-wal']
  const unavailable = { files: [], signals, unavailable: true }
  let db
  try {
    const stat = statOf(index)
    if (!stat) return { files: rolloutPaths(home, id), signals, legacyOnly: true }
    if (!stat.isFile() || !insideHome(index, home)) return unavailable
    const wal = statOf(index + '-wal'), shm = statOf(index + '-shm'), journal = statOf(index + '-journal')
    if ([wal, shm, journal].some(s => s && !s.isFile())) return unavailable
    if (wal && !shm) return { ...unavailable, retry: true }
    // Even a read-only SQLite connection can create WAL sidecars after shutdown.
    // Only use the bare database when checkpointed, and discard a racing result.
    const closedWal = !wal && !journal && usesWal(index)
    const source = closedWal ? pathToFileURL(index).href + '?mode=ro&immutable=1' : index
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    db = new DatabaseSync(source, { readOnly: true, allowExtension: false })
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=20')
    const row = db.prepare('SELECT rollout_path, archived FROM threads WHERE id = ?').get(id)
    const path = row?.rollout_path
    if (closedWal) {
      const after = statOf(index)
      if (!after || stat.ino !== after.ino || stat.mtimeMs !== after.mtimeMs || statOf(index + '-wal') || statOf(index + '-journal'))
        return { ...unavailable, retry: true }
    }
    if (!row) return { ...unavailable, missing: true }
    if (row.archived !== 0 || typeof path !== 'string' || !isAbsolute(path)) return unavailable
    // Rust can return a verbatim (extended-length) Windows path.
    const name = relative(toNamespacedPath(join(home, 'sessions')), toNamespacedPath(path)).split(sep).join('/')
    const match = /^(\d{4})\/(\d{2})\/(\d{2})\/rollout-\1-\2-\3T\d{2}-\d{2}-\d{2}-([a-f0-9-]+)(?:_([a-f0-9-]+))?\.jsonl$/.exec(name)
    if (!match || match[4] !== id || (match[5] && !v7.test(match[5]))) return unavailable
    return { files: [join(home, 'sessions', name)], signals, revertedAt: match[5] && createdAt(match[5]) }
  } catch (error) {
    // Never guess the original file on a locked, incompatible or redirected index.
    return { ...unavailable, retry: error.errcode === 5 || error.errcode === 6 }
  } finally {
    db?.close()
  }
}
