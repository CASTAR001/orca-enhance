import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCodexRequestMetrics } from '../lib/metrics-core/codex-otlp.mjs'
import { createCodexMetricsReceiver } from '../scripts/codex-otlp-metrics.mjs'

const A = '10000000-0000-4000-8000-00000000000a'
const B = '10000000-0000-4000-8000-00000000000b'
const batch = (...records) => ({ resourceLogs: [{ scopeLogs: [{ logRecords: records }] }] })

function event(id, timestamp, fields = {}) {
  const values = { 'event.name': 'codex.sse_event', 'event.kind': 'response.completed',
    'conversation.id': id, input_token_count: '120', cached_token_count: '80', output_token_count: '30',
    reasoning_token_count: '10', ...fields }
  return { timeUnixNano: '0', observedTimeUnixNano: String(timestamp), body: { stringValue: 'private body' },
    attributes: Object.entries(values).map(([key, v]) => ({ key, value: { stringValue: v } })) }
}

test('keeps only selected thread, latest measured request, and numeric fields across batches', () => {
  const m = createCodexRequestMetrics(A)
  assert.throws(() => createCodexRequestMetrics(''))
  const row = event(A, 502)
  const sample = m.ingest(batch(event(B, 600), row, event(A, 501), event(A, 503, { input_token_count: null })))
  assert.deepEqual(sample, { threadId: A, observedAtUnixNano: '502', totalInput: 120, cacheRead: 80,
    cacheWrite: null, totalOutput: 30, reasoning: 10, lastRequestHit: 2 / 3, tps: null })
  assert.equal(m.ingest(batch(row, event(A, 490), event(B, 700))), null)
  assert.equal(m.latest(), sample)
})

test('zero hits, missing or contradictory counters, malformed log and zero denominator', () => {
  const m = createCodexRequestMetrics(A)
  assert.equal(m.ingest(batch(null, event(A, 10, { cached_token_count: '121' }),
    event(A, 11, { reasoning_token_count: '31' }), event(A, 12, { 'event.kind': 'other' }))), null)
  assert.equal(m.ingest(batch(event(A, 20, { cached_token_count: '0' }))).lastRequestHit, 0)
  assert.equal(m.ingest(batch(event(A, 21, { cached_token_count: '0', input_token_count: '0' }))).lastRequestHit, null)
})

function wire(id, ms, kind) {
  const row = event(id, BigInt(ms) * 1_000_000n, { 'event.kind': kind, duration_ms: '1' })
  row.attributes = row.attributes.filter(({ key }) => !key.endsWith('_token_count'))
  return row
}
const start = (id, ms) => wire(id, ms, 'response.created')
const end = (id, ms) => wire(id, ms, 'response.completed')
const usage = (id, ms) => event(id, BigInt(ms) * 1_000_000n)

test('estimates each completed SSE response from source timestamps across batches', async () => {
  const emitted = []
  const receiver = createCodexMetricsReceiver([A, B], sample => emitted.push(sample))
  const url = await receiver.listen()
  try {
    for (const rows of [[start(A, 1000), start(B, 1001)], [end(B, 3001), usage(B, 3003)],
      [end(A, 2000), usage(A, 2002)], [start(A, 1000), end(A, 2000), usage(A, 2002)]]) {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batch(...rows)) })
      assert.equal(res.status, 200)
    }
  } finally { await receiver.close() }
  assert.deepEqual(emitted.map(s => [s.threadId, s.tps, s.tpsBasis]),
    [[B, 15, 'response-window'], [A, 30, 'response-window']])
})

test('keeps the cache result when the speed window is short, incomplete, failed or ambiguous', () => {
  for (const rows of [
    [start(A, 1000), end(A, 1200), usage(A, 1201)],
    [start(B, 1000), end(A, 2000), usage(A, 2001)],
    [start(A, 1000), usage(A, 2001)],
    [start(A, 1000), end(A, 2000), usage(A, 5000)],
    [start(A, 1000), start(A, 1100), end(A, 2000), usage(A, 2001), end(A, 3000), usage(A, 3001)],
    [start(A, 1000), wire(A, 1500, 'response.failed'), end(A, 2000), usage(A, 2001)],
    [start(A, 1000), wire(A, 900, 'response.output_item.added'), end(A, 2000), usage(A, 2001)],
  ]) {
    const sample = createCodexRequestMetrics(A).ingest(batch(...rows))
    assert.equal(sample.lastRequestHit, 2 / 3)
    assert.equal(sample.tps, null)
  }
})

test('loopback OTLP endpoint emits only matching data and rejects browser or oversized requests', async t => {
  const samples = []
  const receiver = createCodexMetricsReceiver(A, s => samples.push(s))
  const url = await receiver.listen()
  t.after(() => receiver.close())
  const post = (body, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body })
  const body = JSON.stringify(batch(event(B, 401), event(A, 400)))
  assert.equal((await post(body, { Origin: 'http://unrelated.example' })).status, 403)
  assert.equal((await post(body, { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await post('[]')).status, 400)
  assert.equal((await post(' '.repeat(2 * 1024 * 1024 + 1))).status, 413)
  assert.equal((await post(body)).status, 200)
  assert.equal((await post(body)).status, 200)
  assert.equal(samples.length, 1)
  assert.equal(samples[0].threadId, A)
  assert.equal(samples[0].lastRequestHit, 2 / 3)
  assert.ok(!JSON.stringify(samples).includes('private body'))
})

test('one endpoint separates selected threads, ignores a third and orders each thread independently', async t => {
  const C = '10000000-0000-4000-8000-00000000000c'
  const samples = []
  const receiver = createCodexMetricsReceiver([A, B].join(','), sample => samples.push(sample))
  const url = await receiver.listen()
  t.after(() => receiver.close())
  const send = async (...records) => {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(batch(...records)) })
    assert.equal(response.status, 200)
  }
  const a = event(A, 50, { cached_token_count: '24' })
  const b = event(B, 30, { cached_token_count: '84' })
  await send(a, b, event(A, 49), event(C, 900), event(B, 25))
  await send(b, event(A, 48), event(B, 31, { cached_token_count: '60' }))
  assert.deepEqual(samples.map(row => [row.threadId, row.lastRequestHit]), [[A, 0.2], [B, 0.7], [B, 0.5]])
  assert.throws(() => createCodexMetricsReceiver(Array(17).fill(A), () => {}))
  assert.throws(() => createCodexMetricsReceiver(A + ',', () => {}))
})

test('a failed publication can be retried with the same OTLP batch', async t => {
  let calls = 0
  const receiver = createCodexMetricsReceiver(A, () => { if (++calls === 1) throw Error('store busy') })
  const url = await receiver.listen()
  t.after(() => receiver.close())
  const body = JSON.stringify(batch(event(A, 100)))
  const send = () => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
  assert.equal((await send()).status, 503)
  assert.equal((await send()).status, 200)
  assert.equal((await send()).status, 200)
  assert.equal(calls, 2)
})

test('WebSocket speed excludes prewarm and requires a matching thread first-output observation', () => {
  const log = (id, ms, name, fields = {}) => event(id, BigInt(ms) * 1_000_000n,
    { 'event.name': name, 'event.kind': '', ...fields })
  const send = (id, ms) => log(id, ms, 'codex.websocket_request', { success: 'true' })
  const first = (id, ms) => log(id, ms, 'codex.turn_ttft')
  const done = (ms, ttft = '100') => event(A, BigInt(ms) * 1_000_000n, { ttft_ms: ttft })
  for (const [records, tps] of [
    [[send(A, 100), send(A, 1000), first(A, 1100), done(3100)], 15],
    [[send(A, 1000), first(B, 1100), done(3100)], null],
    [[send(A, 1000), first(A, 1100), send(A, 1500), done(3100)], null],
    [[send(A, 1000), first(A, 1100), done(3100, '1500')], null],
    [[send(A, 1000), done(3100)], null]
  ]) {
    const sample = createCodexRequestMetrics(A).ingest(batch(...records))
    assert.equal(sample.tps, tps)
    if (tps) {
      assert.equal(sample.tpsBasis, 'first-output-window')
      assert.equal(sample.ttft, 100)
    }
  }
})
