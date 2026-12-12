import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { insideHome, watchLocalEntries } from './local-entries.mjs'

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const tailLimit = 1024 * 1024
let lastRead

export function listedNativeAgy(scope, id) {
  if (!scope?.directory || typeof id !== 'string' || !uuid.test(id)) return false
  const rows = scope.candidates.filter(row => row.harness === 'antigravity' && row.sessionId === id)
  return rows.length === 1 && !rows[0].terminalId
}

// Orca 1.4.295 isolates native AGY under a hash of the Orca chat ID.
// The brain directory inside that slot uses the independent AGY provider ID.
function transcripts(id, home, chat, profile) {
  if (typeof id !== 'string' || !uuid.test(id) || !isAbsolute(home)) return {}
  const tail = join('brain', id, '.system_generated', 'logs', 'transcript.jsonl')
  const legacy = join(home, '.gemini', 'antigravity-cli', tail)
  if (!profile || !isAbsolute(profile)) return { legacy }
  const gemini = join(home, '.gemini')
  // When the default Gemini home and the Orca profile are on different Windows
  // volumes, Orca puts its slots beneath the Gemini home.
  const crossVolume = isAbsolute(relative(gemini, profile))
  const slots = crossVolume ? join(gemini, 'sessions') : join(profile, 'agy-sessions')
  const slotRoot = crossVolume ? home : profile
  const slot = typeof chat === 'string' && uuid.test(chat)
    ? join(slots, createHash('sha256').update(chat).digest('hex').slice(0, 32), tail) : undefined
  try {
    // Once the desktop has slots, a legacy file can be a stale pre-migration copy.
    if (lstatSync(slots, { throwIfNoEntry: false })) return { slot, slotRoot }
    return { legacy, slot, slotRoot }
  } catch { return {} }
}

function lastReply(bytes, start) {
  let end = bytes.lastIndexOf(10)
  while (end > 0) {
    const prev = bytes.lastIndexOf(10, end - 1)
    if (prev < 0 && start) return
    const prefix = bytes.subarray(prev + 1, Math.min(end, prev + 1 + 4096)).toString('utf8')
    end = prev
    if (!prefix.trim()) continue
    // AGY 1.5 writes the accounting header before content. Never parse message
    // bodies or accept lookalike counters embedded inside one.
    const content = /,\s*"content"\s*:/.exec(prefix)
    let row
    try { row = JSON.parse(content ? prefix.slice(0, content.index) + '}' : prefix) }
    catch { return }
    if (row.type !== 'PLANNER_RESPONSE' || row.source !== 'MODEL' || row.status !== 'DONE') continue
    const at = Date.parse(row.created_at)
    if (!Number.isFinite(at) || at <= 0) return
    const input = row.input_tokens, cached = row.cache_read_tokens, total = input + cached
    const known = typeof row.model === 'string' && /^gemini-[\w.-]+$/i.test(row.model) &&
      Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(cached) && cached >= 0 &&
      Number.isSafeInteger(total) && total > 0
    return { at, hit: known ? cached / total : null }
  }
}

export function readLocalAgyUsage(id, home = homedir(), chat, profile = process.env.ORCA_USER_DATA_PATH) {
  const { legacy, slot, slotRoot } = transcripts(id, home, chat, profile)
  const path = legacy || slot
  if (!path) return
  let fd
  try {
    if (!insideHome(path, legacy ? home : slotRoot)) return
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) return
    if (lastRead?.path === path && lastRead.ino === stat.ino && lastRead.dev === stat.dev &&
        lastRead.size === stat.size && lastRead.ctime === stat.ctimeMs && lastRead.mtime === stat.mtimeMs) return lastRead.sample
    const size = Math.min(tailLimit, stat.size), start = stat.size - size
    const buf = Buffer.allocUnsafe(size)
    const length = readSync(fd, buf, 0, size, start)
    const sample = lastReply(buf.subarray(0, length), start)
    lastRead = { path, ino: stat.ino, dev: stat.dev, size: stat.size, ctime: stat.ctimeMs, mtime: stat.mtimeMs, sample }
    return sample
  } catch { /* The current chat may not have published a transcript. */ }
  finally { if (fd !== undefined) closeSync(fd) }
}

export function watchLocalAgyUsage(id, onChange, home = homedir(), chat, profile = process.env.ORCA_USER_DATA_PATH) {
  const { legacy, slot, slotRoot } = transcripts(id, home, chat, profile)
  const stopLegacy = legacy && watchLocalEntries([legacy], home, onChange)
  const stopSlot = slot && watchLocalEntries([slot], slotRoot, onChange)
  return () => { stopLegacy?.(); stopSlot?.() }
}
