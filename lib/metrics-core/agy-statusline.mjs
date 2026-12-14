import { readExport, sessionId, snapshotDirectory, writeExport } from './export-store.mjs'

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null
const totals = (input, output) => ({ input: count(input), cached: null, output: count(output) })
const certainHit = n => n.cacheRead === 0 && (n.input > 0 || n.cacheWrite > 0) ? 0 : null
const percentage = n => Number.isFinite(n) && n >= 0 && n <= 100 ? n : null
const safeModel = id => typeof id === 'string' && id.length <= 160 && !/\p{C}/u.test(id) ? id : null
const speedBasis = 'working-counter-window'

function restoredSpeed(saved) {
  const measured = count(saved.tpsObservedAt) !== null && saved.tpsObservedAt <= saved.observedAt
  const speed = measured && saved.tpsBasis === speedBasis && Number.isFinite(saved.tps) && saved.tps > 0
    ? { tps: saved.tps, tpsBasis: speedBasis, tpsObservedAt: saved.tpsObservedAt } : { tps: null }
  const w = saved.rateWindow
  if (w && count(w.at) !== null && w.at <= saved.observedAt &&
      count(w.total) !== null && count(w.seen) !== null && w.seen >= w.total)
    speed.rateWindow = { at: w.at, total: w.total, seen: w.seen }
  return speed
}

function observeSpeed(metric, previous, input, now) {
  if (!metric.model || metric.model !== previous?.model) previous = null
  if (previous?.tps != null)
    Object.assign(metric, { tps: previous.tps, tpsBasis: speedBasis, tpsObservedAt: previous.tpsObservedAt })
  const total = count(input.context_window?.total_output_tokens)
  const working = input.agent_state === 'working'
  if (total === null || !metric.model || (!working && input.agent_state !== 'idle')) return
  // Count only growth after a working observation. A final idle update can
  // settle the last interval. An idle, tool or login interval never starts one.
  const w = previous?.rateWindow
  const elapsed = w ? now - w.at : 0
  if (w && total >= w.seen && elapsed >= 0 && elapsed <= 120_000) {
    if (total > w.total && elapsed >= 500) {
      metric.tps = (total - w.total) * 1000 / elapsed
      metric.tpsBasis = speedBasis
      metric.tpsObservedAt = now
    } else {
      if (working) metric.rateWindow = { ...w, seen: total }
      return
    }
  }
  if (working) metric.rateWindow = { at: now, total, seen: total }
}

export function readAgySnapshot(store, cwd, id) {
  const saved = readExport(store, snapshotDirectory(store, 'antigravity', cwd, id))
  if (saved?.schema !== 1 || !Number.isSafeInteger(saved.observedAt)) return null
  // Whitelist restored fields too. Unknown versions are left for their own reader.
  const counts = saved.counts
  if (!counts || !['input', 'output', 'cacheRead', 'cacheWrite'].every(k =>
    counts[k] === null || count(counts[k]) !== null)) return null
  return {
    schema: 1, model: safeModel(saved.model),
    counts: { input: counts.input, output: counts.output, cacheRead: counts.cacheRead, cacheWrite: counts.cacheWrite },
    total: totals(saved.total?.input, saved.total?.output),
    contextUsedPercent: percentage(saved.contextUsedPercent), lastRequestHit: certainHit(counts),
    sessionHit: null, ...restoredSpeed(saved), observedAt: saved.observedAt
  }
}

function attributed(input) {
  return input?.product === 'antigravity' && sessionId(input.conversation_id) &&
    (input.session_id == null || input.session_id === input.conversation_id)
}

export function projectAgyStatusLine(input) {
  if (!attributed(input)) return null
  const window = input.context_window, usage = window?.current_usage
  const counts = {
    input: count(usage?.input_tokens), output: count(usage?.output_tokens),
    cacheRead: count(usage?.cache_read_input_tokens), cacheWrite: count(usage?.cache_creation_input_tokens)
  }
  if (Object.values(counts).every(n => n === null) && count(window?.total_output_tokens) === null) return null
  const model = input.model?.id
  const capacity = count(window.context_window_size)
  const pct = window.used_percentage
  return {
    schema: 1,
    model: safeModel(model),
    counts,
    total: totals(window.total_input_tokens, window.total_output_tokens),
    contextUsedPercent: capacity > 0 ? percentage(pct) : null,
    // The statusLine contract names the counters but does not specify input/cache overlap.
    // Zero cache reads on a nonempty input is conclusive under either interpretation.
    lastRequestHit: certainHit(counts),
    sessionHit: null,
    tps: null
  }
}

export function captureAgyStatusLine(store, input, observedAt = Date.now()) {
  if (!attributed(input) || !Number.isSafeInteger(observedAt) || observedAt < 0) return false
  const dir = snapshotDirectory(store, 'antigravity', input.cwd, input.conversation_id)
  if (!dir) return false
  const previous = readAgySnapshot(store, input.cwd, input.conversation_id)
  if (previous && previous.observedAt >= observedAt) return false
  let metric = projectAgyStatusLine(input)
  if (metric) observeSpeed(metric, previous, input, observedAt)
  else if (previous?.rateWindow) {
    // A callback with missing counters breaks continuity, even during tool use.
    const { rateWindow, observedAt: priorAt, ...last } = previous
    metric = last
  } else return false
  if (previous) {
    const { observedAt: priorAt, ...prior } = previous
    if (JSON.stringify(prior) === JSON.stringify(metric)) return false
  }
  return writeExport(store, dir, String(observedAt).padStart(16, '0'), { ...metric, observedAt })
}
