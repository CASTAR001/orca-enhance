import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, toNamespacedPath } from 'node:path'
import { currentRollout, rolloutPaths } from './codex-rollout.mjs'
import { historyLimit, snapshotKey } from './codex-snapshots.mjs'
import { directoryKey } from './identity.mjs'
import { insideHome, watchLocalEntries } from './local-entries.mjs'

const tailLimit = 1024 * 1024
const recoveryLimit = 8 * tailLimit
const cache = new Map()
const eventPrefix = /^\s*\{\s*"timestamp"\s*:\s*"[^"]+"\s*,\s*(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"event_msg"\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"(token_count|task_started|task_complete|turn_aborted|context_compacted)"/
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
  const used = last?.total_tokens, limit = info?.model_context_window
  const prior = state.usage
  // Rate-limit notifications can replay exactly the same billing counters.
  // Do not move the sample clock (or claim a new reading) on those events.
  const unchanged = prior?.total && prior.total.input === total?.input_tokens &&
    prior.total.cached === total.cached_input_tokens && prior.total.output === total.output_tokens &&
    prior.current.input === last?.input_tokens && prior.current.cached === last.cached_input_tokens &&
    prior.current.output === last.output_tokens
  // Only last_token_usage measures the active context. Session totals include
  // past turns and often exceed the entire window many times over.
  state.context = Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(limit) && limit > 0
    ? { used, limit, at: unchanged && state.context?.used === used && state.context.limit === limit ? state.context.at : at } : undefined
  const hit = fraction(last)
  if (hit !== null && !unchanged) {
    const counts = usage => ({
      input: usage.input_tokens, cached: usage.cached_input_tokens,
      output: Number.isSafeInteger(usage.output_tokens) && usage.output_tokens >= 0 ? usage.output_tokens : null
    })
    state.usage = { lastRequestHit: hit, sessionHit: fraction(total), observedAt: at,
      current: counts(last), total: fraction(total) === null ? null : counts(total) }
    if (state.turn) state.turn.usage = state.usage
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

function mergeRows(newer = [], older = []) {
  const rows = new Map()
  for (const row of [...older, ...newer]) rows.set(row[0], row)
  return [...rows.values()].sort((a,b) => b[0] - a[0]).slice(0, historyLimit)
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
    if (kind === 'context_compacted') {
      state.context = undefined
      continue
    }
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
      state.oldest ??= start + pos
      state.turn = id ? { id, start: at, base: state.total } : undefined
    } else {
      if (kind === 'task_complete' && id && state.turn?.id === id) {
        const suffix = line.subarray(Math.max(0, line.length - 200)).toString('utf8')
        const duration = /,"duration_ms":(\d+)(?:,"time_to_first_token_ms":(\d+|null))?\}\}\s*$/.exec(suffix)
        const ms = duration ? Number(duration[1]) : at - state.turn.start
        const measured = speed(state.turn.output, ms, at, 'turn-average')
        const usage = state.turn.usage
        if (usage) {
          state.history = mergeRows([[at, usage.lastRequestHit, usage.sessionHit, measured?.tps ?? null]], state.history)
        }
        if (measured) {
          const first = Number(duration?.[2])
          if (Number.isSafeInteger(first) && first >= 0 && first <= ms) measured.ttft = first
          state.finished = measured
          if (usage) state.checkpoint = { offset: start + pos, boundary: start + end + 1, at,
            usage, context: state.context, finished: measured, total: state.total }
        }
      } else if (kind === 'task_complete') {
        // The first completion can belong to a turn that started just
        // outside this page. Include its end when walking backwards.
        if (state.oldest == null) state.splitEnd ??= start + end + 1
        if (state.live?.tpsBasis === 'request-interval') state.finished = state.live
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
  let remaining = recoveryLimit
  const visited = new Set()
  while (base && remaining > 0 && visited.size < 16 && !visited.has(base.rollout)) {
    if (!Number.isSafeInteger(base.offset) || base.offset <= 0 || !Number.isSafeInteger(base.ordinal)) break
    visited.add(base.rollout)
    let segment
    for (const path of rolloutPaths(home, id, base.rollout)) {
      segment = withRollout(path, home, (fd, stat) => {
        if (base.offset > stat.size || !ownsSession(fd, id, directory, base.offset)) return
        const { state, length, ordinal, limited } = recent(fd, base.offset, 0, {}, remaining)
        remaining -= length
        if (ordinal !== base.ordinal - 1) return limited ? { state: { limited } } : undefined
        // Carry completed measurements, never an open timer across a revert.
        const { usage, finished, total, context, history } = state
        if (usage || finished || limited) return { state: { usage, finished, total, context, history, limited } }
        return { base: historyBase(fd, base.offset) }
      })
      if (segment) break
    }
    if (segment?.state) return segment.state
    base = segment?.base
  }
  return {}
}

function verifiedSnapshot(fd, stat, saved) {
  if (!saved || stat.size < saved.size || stat.size === saved.size && stat.mtimeMs !== saved.mtime ||
      bytes(fd, saved.boundary - 1, 1)[0] !== 10 || bytes(fd, saved.offset - 1, 1)[0] !== 10) return
  const header = bytes(fd, saved.offset, Math.min(256, saved.boundary - saved.offset)).toString('utf8')
  if (eventPrefix.exec(header)?.[1] !== 'task_complete' ||
      Date.parse(/"timestamp"\s*:\s*"([^"]+)"/.exec(header)?.[1]) !== saved.at) return
  return saved
}

// Grow backwards only on a cold miss or a large gap. Read each byte once,
// discard text after projection and never join timers across an unread gap.
function recent(fd, size, boundary, seed, retainedBudget) {
  const floor = Math.max(0, boundary - 1, size - (retainedBudget ?? recoveryLimit))
  let end = size, span = tailLimit, buf
  for (;;) {
    const start = Math.max(floor, size - span)
    const chunk = bytes(fd, start, end - start)
    if (chunk.length !== end - start) throw Error('rollout changed')
    buf = buf ? Buffer.concat([chunk, buf]) : chunk
    const contiguous = start <= boundary
    const state = contiguous ? { ...seed, turn: seed.turn && { ...seed.turn } } : {}
    readEvents(buf, start, state)
    if (start === floor || state.usage && state.finished?.tpsBasis === 'turn-average') {
      const last = buf.lastIndexOf(10)
      let ordinal
      if (retainedBudget && buf.at(-1) === 10) {
        const pos = buf.lastIndexOf(10, buf.length - 2) + 1
        const match = /^\{"timestamp":"[^"]+","ordinal":(\d+),/.exec(buf.toString('utf8', pos, pos + 128))
        if (match && (pos || !start)) ordinal = Number(match[1])
      }
      if (!contiguous && !state.usage && seed.usage) state.usage = seed.usage
      if (!contiguous && !state.finished && seed.finished) state.finished = seed.finished
      if (!contiguous && seed.history) state.history = mergeRows(state.history, seed.history)
      // If a single unfinished line is larger than the ceiling, skip through
      // its next newline instead of reading another 8 MiB on every append.
      return { state, start, ordinal, length: buf.length,
        boundary: last >= 0 ? start + last + 1 : contiguous ? boundary : size,
        limited: !contiguous && (!state.usage || !state.finished || !state.checkpoint) }
    }
    end = start
    span *= 2
  }
}

function previousPage(state, start, end) {
  if (!start) return 0
  return state.splitEnd < end ? state.splitEnd : state.oldest ?? start
}

// Scan independently of the live timer. Each page must move backwards
// even if a single turn is larger than the page budget.
function earlier(fd, end, budget, state) {
  const start = Math.max(0, end - budget)
  const page = {}, buf = bytes(fd, start, end - start)
  if (buf.length !== end - start) throw Error('rollout changed')
  readEvents(buf, start, page)
  if (!state.history?.length && page.checkpoint) state.recovered = page.checkpoint
  state.history = mergeRows(state.history, page.history)
  return previousPage(page, start, end)
}

// Cache numeric results and the last complete line boundary, never message bytes.
function readCurrent(fd, stat, path, id, directory, home, head, snapshots, older) {
  // A paginated thread can have a superseded original even on a cold start.
  // Only pre-ordinal logs can be used without the authoritative index.
  if (head.legacyOnly && /"ordinal"\s*:/.test(bytes(fd, 0, 128).toString('utf8').split('\n', 1)[0]))
    return { unavailable: true }
  const key = JSON.stringify([path, directory])
  const prev = cache.get(key)
  const same = prev && prev.dev === stat.dev && prev.ino === stat.ino && prev.birth === stat.birthtimeMs
  const warm = same && (!snapshots || prev.snapshots === snapshots)
  const unchanged = warm && prev.size === stat.size && prev.mtime === stat.mtimeMs
  if (unchanged && !(older && prev.receipt.moreHistory)) return prev.receipt
  const append = unchanged || warm && stat.size > prev.size
  if (!append && !ownsSession(fd, id, directory)) return
  const diskKey = snapshots && snapshotKey(path, directory, stat)
  const stored = !append && snapshots && snapshots.get(diskKey)
  const saved = stored && verifiedSnapshot(fd, stat, stored[0])
  let seed = {}, cursor
  if (append) seed = prev.state
  else if (saved) {
    seed = { usage: saved.usage, finished: saved.finished, total: saved.total, context: saved.context, history: stored[1] }
    cursor = stored[2]
    if (!seed.history) {
      seed.history = [[saved.at, saved.usage.lastRequestHit, saved.usage.sessionHit, saved.finished.tps]]
      cursor = earlier(fd, saved.boundary, tailLimit, seed)
    }
  } else if (head.revertedAt) seed = retainedState(historyBase(fd, stat.size), home, id, directory)
  const from = append ? prev.boundary : saved?.boundary || 0
  const { state, start, boundary, limited } = recent(fd, stat.size, from, seed)
  if (append) cursor = prev.cursor
  if (cursor == null || start > from) cursor = previousPage(state, start, stat.size)
  delete state.oldest
  delete state.splitEnd
  const canRead = () => cursor > 0 && (state.history?.length || 0) < historyLimit
  // A long active turn can push the preceding start out of the cold tail.
  // Recover one bounded page ending before the active turn, once on cold open.
  const recover = !append && !saved && !state.history?.length && (state.turn || state.usage)
  if ((older || recover) && canRead()) cursor = earlier(fd, cursor, recoveryLimit, state)
  const checkpoint = state.checkpoint
  delete state.checkpoint
  const anchor = checkpoint || state.recovered || (append ? prev.anchor : saved)
  if (snapshots && anchor && (checkpoint || state.recovered || older || saved && !stored[1]))
    snapshots.save(diskKey, anchor, stat, state.history?.filter(row => row[0] <= anchor.at), cursor)
  delete state.recovered
  const measurement = state.live || state.finished
  const sample = state.usage || measurement || state.context ? { ...state.usage, ...measurement,
    ...(state.context && { context: state.context }) } : undefined
  const receipt = { sample, history: state.history, moreHistory: canRead(),
    limited: limited || !!(!checkpoint && (state.limited || append && prev.receipt.limited)),
    restored: !!((saved || append && prev.receipt.restored) && !checkpoint && state.usage === seed.usage && !state.live) }
  delete state.limited
  cache.delete(key)
  cache.set(key, { dev: stat.dev, ino: stat.ino, birth: stat.birthtimeMs, size: stat.size,
    mtime: stat.mtimeMs, boundary, state, receipt, snapshots, anchor, cursor })
  if (cache.size > 16) cache.delete(cache.keys().next().value)
  return receipt
}

function readReceipt(head, id, directory, home, snapshots, older) {
  if (!directory) return {}
  for (const path of head.files) {
    const result = withRollout(path, home, (fd, stat) =>
      readCurrent(fd, stat, path, id.toLowerCase(), directory, home, head, snapshots, older))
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

export function codexReceipt(id, directory, explicitHome, snapshots, older = false) {
  const { home, head } = sourceFor(id, explicitHome)
  return readReceipt(head, id, directory, home, snapshots, older)
}

export function readLocalCodexUsage(id, directory, home) {
  return codexReceipt(id, directory, home).sample
}

export function watchLocalCodexUsage(id, directory, onChange, explicitHome, snapshots) {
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
      onChange(readReceipt(source.head, id, directory, source.home, snapshots))
    })
  }
  bind(sourceFor(id, explicitHome))
  const dispose = () => stop()
  dispose.status = () => stop.status()
  return dispose
}
