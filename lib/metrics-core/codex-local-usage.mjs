import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, toNamespacedPath } from 'node:path'
import { currentRollout, rolloutPaths } from './codex-rollout.mjs'
import { directoryKey } from './identity.mjs'
import { insideHome, watchLocalEntries } from './local-entries.mjs'

const tailLimit = 1024 * 1024
const cache = new Map()
const eventPrefix = /^\s*\{\s*"timestamp"\s*:\s*"[^"]+"\s*,\s*(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"event_msg"\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"(token_count|task_started|task_complete|turn_aborted)"/
const cwdField = /,"cwd":("(?:[^"\\]|\\.)*")/

function codexHome() {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex')
  // Codex records absolute, resolved paths when the home itself is a link.
  try { return isAbsolute(root) ? realpathSync(root) : root } catch { return root }
}

function bytes(fd, pos, length) {
  const buf = Buffer.allocUnsafe(length)
  return buf.subarray(0, readSync(fd, buf, 0, length, pos))
}

function ownsSession(fd, id, directory, limit = 8192) {
  // Decode only the identity prefix. The next metadata fields may contain instructions.
  const prefix = bytes(fd, 0, Math.min(limit, 8192)).toString('utf8').split('\n', 1)[0]
  const match = cwdField.exec(prefix)
  if (!match) return false
  try {
    const meta = JSON.parse(prefix.slice(0, match.index + match[0].length) + '}}')
    return meta.type === 'session_meta' && meta.payload.id === id && typeof meta.payload.cwd === 'string' &&
      directoryKey(toNamespacedPath(meta.payload.cwd)) === directoryKey(toNamespacedPath(directory))
  } catch { return false }
}

function fraction(usage) {
  const input = usage?.input_tokens, cached = usage?.cached_input_tokens
  if (Number.isSafeInteger(input) && input > 0 && Number.isSafeInteger(cached) && cached >= 0 && cached <= input)
    return cached / input
  return null
}

function speed(output, ms, at, basis) {
  if (Number.isSafeInteger(output) && output > 0 && Number.isFinite(ms) && ms >= 500)
    return { tps: output * 1000 / ms, tpsStartedAt: at - ms, tpsObservedAt: at, tpsBasis: basis }
}

function applyUsage(state, info, at) {
  const last = info?.last_token_usage, total = info?.total_token_usage
  const hit = fraction(last)
  if (hit !== null) {
    const counts = usage => ({
      input: usage.input_tokens, cached: usage.cached_input_tokens,
      output: Number.isSafeInteger(usage.output_tokens) && usage.output_tokens >= 0 ? usage.output_tokens : null
    })
    state.usage = { lastRequestHit: hit, sessionHit: fraction(total), observedAt: at,
      current: counts(last), total: fraction(total) === null ? null : counts(total) }
  }
  const output = total?.output_tokens, step = last?.output_tokens
  if (!Number.isSafeInteger(output) || !Number.isSafeInteger(step) || step < 0 || step > output) return
  const before = state.total
  if (output === before) return // quota-only notifications can repeat a billed sample
  const active = state.turn
  if (before != null && output < before) {
    state.turn = state.live = undefined
    state.intervalAt = undefined
  } else if (active) {
    active.base ??= output - step
    active.output = output - active.base
    state.live = speed(active.output, at - active.start, at, 'turn-progress')
  } else if (state.intervalAt && output - before === step) {
    // A cold bounded tail may start inside a long turn. Bound this estimate to
    // two adjacent accounting events, without crossing a turn boundary.
    state.live = speed(step, at - state.intervalAt, at, 'request-interval')
  }
  state.total = output
  state.intervalAt = at
}

function readEvents(buf, start, state) {
  let pos = start === 0 ? 0 : buf.indexOf(10) + 1
  if (start && !pos) return
  for (let end; (end = buf.indexOf(10, pos)) >= 0; pos = end + 1) {
    const line = buf.subarray(pos, end)
    const header = line.subarray(0, 256).toString('utf8')
    const kind = eventPrefix.exec(header)?.[1]
    if (!kind) continue
    const at = Date.parse(/"timestamp"\s*:\s*"([^"]+)"/.exec(header)?.[1])
    if (!Number.isFinite(at) || at <= 0) continue
    if (kind === 'token_count') {
      if (line.length > 65536) continue
      try {
        const event = JSON.parse(line)
        if (event.type === 'event_msg' && event.payload?.type === kind && event.payload.info)
          applyUsage(state, event.payload.info, at)
      } catch { /* Ignore malformed accounting records. */ }
      continue
    }
    // The completion may include a copy of the final answer. Consume only the
    // identity prefix and the numeric timing suffix; never parse the answer.
    const identity = header.split(',"last_agent_message":', 1)[0]
    const id = /"turn_id"\s*:\s*"([\w-]+)"/.exec(identity)?.[1]
    if (kind === 'task_started') {
      state.turn = id ? { id, start: at, base: state.total } : undefined
    } else {
      if (kind === 'task_complete' && id && state.turn?.id === id) {
        const suffix = line.subarray(Math.max(0, line.length - 200)).toString('utf8')
        const duration = /,"duration_ms":(\d+)(?:,"time_to_first_token_ms":(?:\d+|null))?\}\}\s*$/.exec(suffix)
        const ms = duration ? Number(duration[1]) : at - state.turn.start
        state.finished = speed(state.turn.output, ms, at, 'turn-average') || state.finished
      } else if (kind === 'task_complete' && state.live?.tpsBasis === 'request-interval') {
        state.finished = state.live
      }
      state.turn = undefined
    }
    state.live = state.intervalAt = undefined
  }
}

// Codex places history_base after the instructions. Match only the numeric cutoff
// and the UUID in the metadata line. Never deserialize instructions or messages.
function historyBase(fd, size) {
  const header = bytes(fd, 0, Math.min(size, 256 * 1024))
  const end = header.indexOf(10)
  if (end < 0) return
  const match = /,"history_base":\{"thread_id":"([a-f0-9-]+)","end_ordinal_exclusive":(\d+),"end_byte_offset":(\d+)\}/.exec(header.toString('utf8', 0, end))
  if (match) return { rollout: match[1], ordinal: Number(match[2]), offset: Number(match[3]) }
}

function withRollout(path, home, read) {
  let fd
  try {
    if (!insideHome(path, home) || !lstatSync(path).isFile()) return
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    const stat = fstatSync(fd)
    if (stat.isFile()) return read(fd, stat)
  } catch { /* Unavailable or being replaced. */ }
  finally { if (fd !== undefined) closeSync(fd) }
}

// A replacement starts empty. Only inspect the retained prefix of the same
// conversation. A fork's foreign history and all discarded bytes are out of bounds.
function retainedState(base, home, id, directory) {
  let remaining = tailLimit
  const visited = new Set()
  while (base && remaining > 0 && visited.size < 16 && !visited.has(base.rollout)) {
    if (!Number.isSafeInteger(base.offset) || base.offset <= 0 || !Number.isSafeInteger(base.ordinal)) break
    visited.add(base.rollout)
    let segment
    for (const path of rolloutPaths(home, id, base.rollout)) {
      segment = withRollout(path, home, (fd, stat) => {
        if (base.offset > stat.size || !ownsSession(fd, id, directory, base.offset)) return
        const start = Math.max(0, base.offset - remaining)
        const buf = bytes(fd, start, base.offset - start)
        if (buf.length !== base.offset - start || buf.at(-1) !== 10) return
        const last = buf.lastIndexOf(10, buf.length - 2) + 1
        const ordinal = /^\{"timestamp":"[^"]+","ordinal":(\d+),/.exec(buf.toString('utf8', last, last + 128))
        if (!ordinal || Number(ordinal[1]) + 1 !== base.ordinal) return
        remaining -= buf.length
        const state = {}
        readEvents(buf, start, state)
        // Carry completed measurements, never an open timer across a revert.
        const { usage, finished, total } = state
        if (usage || finished) return { state: { usage, finished, total } }
        return { base: historyBase(fd, base.offset) }
      })
      if (segment) break
    }
    if (segment?.state) return segment.state
    base = segment?.base
  }
  return {}
}

// Cache numeric results and the last complete line boundary, never message bytes.
function readCurrent(fd, stat, path, id, directory, home, head) {
  // A paginated thread can have a superseded original even on a cold start.
  // Only pre-ordinal logs can be used without the authoritative index.
  if (head.legacyOnly && /"ordinal"\s*:/.test(bytes(fd, 0, 128).toString('utf8').split('\n', 1)[0]))
    return { unavailable: true }
  const key = JSON.stringify([path, directory])
  const prev = cache.get(key)
  const same = prev && prev.dev === stat.dev && prev.ino === stat.ino && prev.birth === stat.birthtimeMs
  if (same && prev.size === stat.size && prev.mtime === stat.mtimeMs) return { sample: prev.sample }
  const append = same && stat.size > prev.size
  if (!append && !ownsSession(fd, id, directory)) return
  // Include the preceding newline so the first appended record is independently framed.
  const start = Math.max(0, stat.size - tailLimit, append ? prev.boundary - 1 : 0)
  const buf = bytes(fd, start, stat.size - start)
  const contiguous = append && start <= prev.boundary
  let state = append ? prev.state : {}
  if (!append && head.revertedAt) state = retainedState(historyBase(fd, stat.size), home, id, directory)
  if (!contiguous && (append || start)) state = { usage: state.usage, finished: state.finished }
  readEvents(buf, start, state)
  const measurement = state.live || state.finished
  const sample = state.usage || measurement ? { ...state.usage, ...measurement } : undefined
  const last = buf.lastIndexOf(10)
  const boundary = last >= 0 ? start + last + 1 : (append ? prev.boundary : 0)
  cache.delete(key)
  cache.set(key, { dev: stat.dev, ino: stat.ino, birth: stat.birthtimeMs, size: stat.size,
    mtime: stat.mtimeMs, boundary, state, sample })
  if (cache.size > 16) cache.delete(cache.keys().next().value)
  return { sample }
}

function readReceipt(head, id, directory, home) {
  if (!directory) return {}
  for (const path of head.files) {
    const result = withRollout(path, home, (fd, stat) =>
      readCurrent(fd, stat, path, id.toLowerCase(), directory, home, head))
    if (result) return { ...result, revertedAt: head.revertedAt }
  }
  return { unavailable: head.unavailable, revertedAt: head.revertedAt }
}

// With a custom CODEX_HOME, Orca can launch Codex in its shared runtime
// home. Only a missing thread may use that exact index. Never try another
// account, a guessed file, or a fallback after a lock, archive or bad pointer.
function sourceFor(id, explicitHome) {
  const home = explicitHome ?? codexHome()
  const head = currentRollout(home, id)
  const profile = process.env.ORCA_USER_DATA_PATH
  const primary = { home, head }
  if (explicitHome || !profile || !isAbsolute(profile) || !(head.missing || head.legacyOnly)) return primary
  const shared = join(profile, 'codex-runtime-home', 'home')
  try {
    if (home === shared || !lstatSync(shared, { throwIfNoEntry: false })?.isDirectory() ||
        !insideHome(shared, profile)) return primary
    if (head.legacyOnly && head.files.some(file => lstatSync(file, { throwIfNoEntry: false }))) return primary
    const managed = currentRollout(shared, id)
    if (!managed.legacyOnly && !managed.missing) return { home: shared, head: managed }
  } catch { /* The optional runtime home may not exist. */ }
  return primary
}

export function codexReceipt(id, directory, explicitHome) {
  const { home, head } = sourceFor(id, explicitHome)
  return readReceipt(head, id, directory, home)
}

export function readLocalCodexUsage(id, directory, home) {
  return codexReceipt(id, directory, home).sample
}

export function watchLocalCodexUsage(id, directory, onChange, explicitHome) {
  let stop
  function bind(source) {
    const { home } = source
    let initial = true, retries = 0
    stop = watchLocalEntries(schedule => {
      if (!initial) source = sourceFor(id, explicitHome)
      initial = false
      if (source.home !== home) return []
      const head = source.head
      if (!head.retry) retries = 0
      else if (retries++ < 3) schedule()
      return [...head.files, ...(head.signals || [])]
    }, home, () => {
      if (source.home !== home) {
        stop()
        bind(source)
      }
      onChange(readReceipt(source.head, id, directory, source.home))
    })
  }
  bind(sourceFor(id, explicitHome))
  return () => stop()
}
