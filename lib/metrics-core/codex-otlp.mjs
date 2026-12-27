// The Codex OTLP completion log identifies a thread and one provider request.
// It carries neither a stable request ID nor the duration of decoding.
import { codexThreadId, snapshotDirectory, readExport, writeExport } from './export-store.mjs'
const keys = new Set(['event.name', 'event.kind', 'conversation.id', 'input_token_count',
  'cached_token_count', 'cache_write_token_count', 'output_token_count', 'reasoning_token_count',
  'duration_ms', 'error.message', 'ttft_ms', 'success'])
const list = value => Array.isArray(value) ? value : []

function count(value) {
  if (typeof value === 'string' && /^\d{1,16}$/.test(value)) value = Number(value)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function telemetryRecord(log, allowed) {
  const fields = new Map()
  for (const item of list(log?.attributes)) {
    if (!keys.has(item?.key)) continue
    if (fields.has(item.key)) return
    fields.set(item.key, item.key === 'error.message' ? true : item.value?.stringValue ?? item.value?.intValue)
  }
  const identity = fields.get('conversation.id')
  const threadId = typeof identity === 'string' && identity.length === 36 ? identity.toLowerCase() : null
  if (!['codex.sse_event', 'codex.websocket_request', 'codex.turn_ttft'].includes(fields.get('event.name'))) return
  if (!threadId || !codexThreadId.test(threadId)) return
  if (allowed && !allowed.has(threadId)) return
  // Codex 0.172 emits timeUnixNano="0" and a populated observedTimeUnixNano.
  const timestamp = [log.timeUnixNano, log.observedTimeUnixNano].find(value =>
    typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value))
  if (timestamp) return { threadId, fields, timestamp }
}

function completion({ fields, threadId, timestamp }) {
  if (fields.get('event.name') !== 'codex.sse_event' || fields.get('event.kind') !== 'response.completed') return
  const totalInput = count(fields.get('input_token_count'))
  const cacheRead = count(fields.get('cached_token_count'))
  if (totalInput === null || cacheRead === null || cacheRead > totalInput) return
  const totalOutput = count(fields.get('output_token_count'))
  const reasoning = count(fields.get('reasoning_token_count'))
  if (totalOutput !== null && reasoning !== null && reasoning > totalOutput) return
  return {
    threadId, observedAtUnixNano: timestamp, totalInput, cacheRead,
    cacheWrite: count(fields.get('cache_write_token_count')), totalOutput, reasoning,
    lastRequestHit: totalInput ? cacheRead / totalInput : null, tps: null,
    ...(count(fields.get('ttft_ms')) !== null && { ttft: count(fields.get('ttft_ms')) }),
  }
}

// HTTP/SSE has one wire end and a separate accounting record. An unambiguous
// created -> wire end measures the client-observed response, including waits.
function observeResponse(clock, { fields, timestamp }, sample) {
  const at = BigInt(timestamp)
  if (at <= clock.last) {
    clock.start = clock.end = clock.socketSent = clock.firstOutput = null
    return
  }
  if (at - clock.last > 900_000_000_000n) {
    clock.open = 0
    clock.start = clock.end = clock.socketSent = clock.firstOutput = null
  }
  clock.last = at
  const name = fields.get('event.name')
  if (name === 'codex.websocket_request') {
    clock.start = clock.end = clock.firstOutput = null
    clock.open = 0
    clock.socketSent = !fields.has('error.message') && fields.get('success') === 'true' ? at : null
    return
  }
  if (name === 'codex.turn_ttft') {
    if (clock.socketSent != null) clock.firstOutput = at
    return
  }
  const kind = fields.get('event.kind')
  if (fields.has('error.message') || kind === 'response.failed' || kind === 'response.incomplete') {
    clock.start = clock.end = clock.socketSent = clock.firstOutput = null
    if (kind === 'response.failed' || kind === 'response.incomplete') clock.open = Math.max(0, clock.open - 1)
    return
  }
  // The WebSocket prewarm is also a successful send. Require the thread's first
  // output event and cross-check the completion's per-request TTFT before pairing.
  if (kind === 'response.completed' && clock.socketSent != null) {
    const sent = clock.socketSent, first = clock.firstOutput
    clock.socketSent = clock.firstOutput = null
    const ttft = count(fields.get('ttft_ms'))
    if (sample && first != null && ttft !== null && Math.abs(Number(first - sent) / 1e6 - ttft) <= 250)
      return { seconds: Number(at - first) / 1e9, basis: 'first-output-window' }
    return
  }
  if (kind === 'response.created') {
    clock.socketSent = clock.firstOutput = null
    clock.start = clock.open === 0 ? at : null
    clock.end = null
    clock.open++
  } else if (kind === 'response.completed' && count(fields.get('duration_ms')) !== null && !fields.has('input_token_count')) {
    clock.end = clock.open === 1 ? at : null
    clock.open = Math.max(0, clock.open - 1)
  } else if (kind === 'response.completed') {
    const { start, end } = clock
    clock.start = clock.end = null
    if (!sample || clock.open || start == null || end == null || at - end > 1_000_000_000n) return
    return { seconds: Number(end - start) / 1e9, basis: 'response-window' }
  }
}

export function createCodexThreadMetrics(threadIds, { allExported = false } = {}) {
  if (!allExported && (!Array.isArray(threadIds) || !threadIds.length || threadIds.length > 16 ||
      threadIds.some(id => typeof id !== 'string' || !codexThreadId.test(id))))
    throw new Error('Expected 1 to 16 Codex thread UUIDs')
  const allowed = allExported ? null : new Set(threadIds.map(id => id.toLowerCase()))
  const latest = new Map()
  const clocks = new Map()
  return {
    ingest(payload) {
      const changed = new Map()
      for (const resource of list(payload?.resourceLogs)) {
        for (const scope of list(resource?.scopeLogs)) {
          for (const record of list(scope?.logRecords)) {
            const event = telemetryRecord(record, allowed)
            if (!event) continue
            const id = event.threadId
            const clock = clocks.get(id) || { last: 0n, open: 0, start: null, end: null }
            clocks.delete(id)
            clocks.set(id, clock)
            if (clocks.size > 128) {
              const oldest = clocks.keys().next().value
              clocks.delete(oldest)
              latest.delete(oldest)
            }
            const sample = completion(event)
            const window = observeResponse(clock, event, sample)
            if (!sample) continue
            if (window && window.seconds >= 0.5 && window.seconds <= 900 && sample.totalOutput > 0) {
              sample.tps = sample.totalOutput / window.seconds
              sample.tpsBasis = window.basis
            }
            const prior = latest.get(sample.threadId)
            if (prior && BigInt(prior.observedAtUnixNano) >= BigInt(sample.observedAtUnixNano)) continue
            if (allExported && sample.tps == null && prior?.tps != null) {
              sample.tps = prior.tps
              sample.tpsBasis = prior.tpsBasis
              sample.tpsObservedAt = prior.tpsObservedAt ?? Number(BigInt(prior.observedAtUnixNano) / 1_000_000n)
            }
            latest.set(sample.threadId, Object.freeze(sample))
            changed.set(sample.threadId, sample)
          }
        }
      }
      return [...changed.values()]
    },
    latest: id => typeof id === 'string' ? latest.get(id.toLowerCase()) ?? null : null,
  }
}

export function createCodexRequestMetrics(threadId) {
  const metrics = createCodexThreadMetrics([threadId])
  return {
    ingest: payload => metrics.ingest(payload)[0] ?? null,
    latest: () => metrics.latest(threadId),
  }
}

export function readCodexSnapshot(store, id) {
  const saved = readExport(store, snapshotDirectory(store, 'codex', null, id))
  if (saved?.schema !== 1 || typeof saved.order !== 'string' || !/^[1-9]\d{0,19}$/.test(saved.order) ||
      !Number.isSafeInteger(saved.totalInput) || saved.totalInput < 0 ||
      !Number.isSafeInteger(saved.cacheRead) || saved.cacheRead < 0 || saved.cacheRead > saved.totalInput) return null
  const observedAt = Number(BigInt(saved.order) / 1_000_000n)
  const speed = Number.isFinite(saved.tps) && saved.tps > 0 && Number.isSafeInteger(saved.tpsObservedAt) &&
    saved.tpsObservedAt >= 0 && saved.tpsObservedAt <= observedAt
  return { order: saved.order, observedAt, lastRequestHit: saved.totalInput ? saved.cacheRead / saved.totalInput : null,
    current: { input: saved.totalInput, cached: saved.cacheRead, output: count(saved.totalOutput) },
    ...(count(saved.ttft) !== null && { ttft: count(saved.ttft) }),
    tpsBasis: speed && saved.tpsBasis === 'first-output-window' ? 'first-output-window' : 'response-window',
    tps: speed ? saved.tps : null, tpsObservedAt: speed ? saved.tpsObservedAt : null }
}

export function captureCodexSnapshot(store, sample) {
  const dir = snapshotDirectory(store, 'codex', null, sample.threadId)
  const previous = readCodexSnapshot(store, sample.threadId)
  const order = sample.observedAtUnixNano
  if (!dir || (previous && BigInt(previous.order) >= BigInt(order))) return false
  const at = Number(BigInt(order) / 1_000_000n)
  return writeExport(store, dir, order.padStart(20, '0'), { schema: 1, order,
    totalInput: sample.totalInput, cacheRead: sample.cacheRead, totalOutput: count(sample.totalOutput),
    ...(count(sample.ttft) !== null && { ttft: count(sample.ttft) }),
    tps: sample.tps ?? previous?.tps ?? null,
    tpsBasis: sample.tpsBasis ?? previous?.tpsBasis,
    tpsObservedAt: sample.tps != null ? (sample.tpsObservedAt ?? at) : previous?.tpsObservedAt ?? null })
}
