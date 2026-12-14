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

const valid = n => Number.isSafeInteger(n) && n >= 0

// A planner step can finish with text or a tool call. Neither payload is needed.
function accounting(prefix) {
  const stop = /,\s*"(?:content|tool_calls|tool_results|thinking|attachments)"\s*:/.exec(prefix)
  let row
  try { row = JSON.parse(stop ? prefix.slice(0, stop.index) + '}' : prefix) }
  catch { return }
  if (!row || typeof row.type !== 'string') return
  if (row.type !== 'PLANNER_RESPONSE' || row.source !== 'MODEL' || row.status !== 'DONE') return null
  const at = Date.parse(row.created_at)
  if (!Number.isFinite(at) || at <= 0) return
  const gemini = typeof row.model === 'string' && /^gemini-[\w.-]+$/i.test(row.model)
  const cached = gemini && valid(row.cache_read_tokens) ? row.cache_read_tokens : null
  const input = cached !== null && valid(row.input_tokens) && valid(row.input_tokens + cached)
    ? row.input_tokens + cached : null
  return { at, hit: input > 0 ? cached / input : null, step: row.step_index, input, cached,
    output: gemini && valid(row.output_tokens) ? row.output_tokens : null }
}

function lastReply(bytes, start) {
  let end = bytes.lastIndexOf(10)
  while (end > 0) {
    const prev = bytes.lastIndexOf(10, end - 1)
    if (prev < 0 && start) return
    const prefix = bytes.subarray(prev + 1, Math.min(end, prev + 1 + 4096)).toString('utf8')
    end = prev
    if (!prefix.trim()) continue
    const row = accounting(prefix)
    if (row !== null) return row && { at: row.at, hit: row.hit }
  }
}

// This wider read is exclusively for a visible panel. A passive bar refresh keeps
// the original 1 MiB bound. Nothing from a log line is stored beyond counters.
let lastPanel
export async function readAgyPanelUsage(id, signal, chat, home = homedir(), profile = process.env.ORCA_USER_DATA_PATH) {
  const { legacy, slot, slotRoot } = transcripts(id, home, chat, profile)
  const path = legacy || slot
  if (!path) return
  let fd
  try {
    signal.throwIfAborted()
    if (!insideHome(path, legacy ? home : slotRoot)) return
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size) return
    const key = s => JSON.stringify([path, s.dev, s.ino, s.size, s.ctimeMs, s.mtimeMs, s.nlink])
    const version = key(stat)
    if (lastPanel?.version === version) return lastPanel.sample
    const start = Math.max(0, stat.size - 64 * tailLimit)
    const buf = Buffer.allocUnsafe(Math.min(stat.size, 256 * 1024))
    const header = Buffer.allocUnsafe(4096)
    let used = 0, skipping = start > 0, partial = skipping, latest, step = -1
    const total = { input: 0, cached: 0, output: 0 }
    function consume() {
      const prefix = header.toString('utf8', 0, used)
      if (!prefix.trim()) return
      const row = accounting(prefix)
      if (row === null) return
      if (!row) { partial = true; return }
      if (valid(row.step)) {
        if (row.step <= step) { partial = true; return }
        step = row.step
      }
      latest = row
      for (const k of Object.keys(total)) {
        total[k] = valid(total[k]) && valid(row[k]) && valid(total[k] + row[k]) ? total[k] + row[k] : null
      }
    }
    for (let pos = start; pos < stat.size;) {
      signal.throwIfAborted()
      const n = readSync(fd, buf, 0, Math.min(buf.length, stat.size - pos), pos)
      if (!n) return
      const block = buf.subarray(0, n)
      for (let i = 0; i < n;) {
        const end = block.indexOf(10, i)
        if (!skipping && used < header.length) used += block.copy(header, used, i, end < 0 ? n : end)
        if (end < 0) break
        if (!skipping) consume()
        used = 0
        skipping = false
        i = end + 1
      }
      pos += n
      if (pos < stat.size) await new Promise(resolve => setImmediate(resolve))
    }
    if (!latest || key(fstatSync(fd)) !== version) return
    const { at, hit, input, cached, output } = latest
    const sample = { at, hit, tokens: { current: { input, cached, output }, total, partial, source: 'gemini' },
      sessionHit: !partial && total.input > 0 && valid(total.cached) ? total.cached / total.input : null }
    lastPanel = { version, sample }
    return sample
  } catch { signal.throwIfAborted() }
  finally { if (fd !== undefined) closeSync(fd) }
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
