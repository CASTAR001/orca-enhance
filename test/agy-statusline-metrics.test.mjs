import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { captureAgyStatusLine, projectAgyStatusLine, readAgySnapshot } from '../lib/metrics-core/agy-statusline.mjs'

const script = fileURLToPath(new URL('../scripts/agy-statusline-metrics.mjs', import.meta.url))
const store = mkdtempSync(join(tmpdir(), 'agy-statusline-metrics-'))
const cwd = '/isolated/project'
const payload = (id, read = 21) => ({
  product: 'antigravity', conversation_id: id, session_id: id, cwd,
  model: { id: 'Gemini test', display_name: 'personal detail' },
  email: 'private@example.invalid', transcript_path: '/never/read',
  context_window: {
    used_percentage: 18.3, context_window_size: 10000, total_input_tokens: 1830,
    current_usage: { input_tokens: 55, output_tokens: 11, cache_creation_input_tokens: 0, cache_read_input_tokens: read }
  }
})

test('use only attributed statusLine snapshots and keep missing rates distinct from zero', () => {
  const a = payload('session-A')
  const metric = projectAgyStatusLine(a)
  assert.deepEqual(metric.counts, { input: 55, output: 11, cacheRead: 21, cacheWrite: 0 })
  assert.equal(metric.contextUsedPercent, 18.3)
  assert.equal(metric.lastRequestHit, null)
  assert.equal(metric.sessionHit, null)
  assert.equal(metric.tps, null)
  assert.equal(projectAgyStatusLine(payload('session-A', 0)).lastRequestHit, 0)
  a.context_window.current_usage = { cache_read_input_tokens: 0 }
  assert.equal(projectAgyStatusLine(a).lastRequestHit, null)
  a.context_window.current_usage = null
  assert.equal(projectAgyStatusLine(a), null)
  assert.equal(projectAgyStatusLine({ ...payload('session-A'), product: 'other' }), null)
  assert.equal(projectAgyStatusLine({ ...payload('session-A'), session_id: 'different' }), null)
  assert.equal(projectAgyStatusLine(payload('')), null)
  assert.equal(projectAgyStatusLine(payload('../invalid')), null)
})

test('keep only numeric observations bound to the specific directory and conversation', () => {
  const a = payload('session-A'), b = payload('session-B', 32)
  a.context_window.total_input_tokens = 700
  a.context_window.total_output_tokens = 91
  assert.ok(captureAgyStatusLine(store, a, 100))
  assert.ok(captureAgyStatusLine(store, b, 101))
  assert.equal(captureAgyStatusLine(store, a, 110), false)
  assert.equal(captureAgyStatusLine(store, payload('session-A', 50), 99), false)
  const restored = readAgySnapshot(store, cwd, 'session-A')
  assert.equal(restored.counts.cacheRead, 21)
  assert.deepEqual(restored.total, { input:700, cached:null, output:91 })
  assert.equal(readAgySnapshot(store, cwd, 'session-B').counts.cacheRead, 32)
  assert.equal(readAgySnapshot(store, '/other', 'session-A'), null)
  assert.doesNotMatch(JSON.stringify(restored), /private@example|never\/read|personal detail|isolated\/project|session-A/)
  assert.ok(captureAgyStatusLine(store, payload('session-A', 75), 120))
  for (const key of readdirSync(store)) {
    const files = readdirSync(join(store, key))
    assert.equal(files.length, 1)
    if (process.platform !== 'win32') assert.equal(statSync(join(store, key, files[0])).mode & 0o777, 0o600)
  }
})

test('AGY samples positive output growth per active session and retains the last estimate on idle', () => {
  const inject = (id, now, state, total, model = 'sample') => {
    const input = payload(id)
    input.model.id = model
    input.agent_state = state
    input.context_window.total_output_tokens = total
    if (total === 0 || total == null) input.context_window.current_usage = null
    return captureAgyStatusLine(store, input, now)
  }
  const a = 'speed-A', b = 'speed-B'
  const get = id => readAgySnapshot(store, cwd, id)
  inject(a, 1000, 'working', 0)
  inject(b, 1000, 'working', 100)
  inject(a, 1200, 'working', 5)
  assert.equal(get(a).tps, null)
  inject(a, 2000, 'working', 30)
  inject(b, 3000, 'idle', 120)
  assert.equal(get(a).tps, 30)
  assert.equal(get(b).tps, 10)
  assert.equal(get(b).tpsBasis, 'working-counter-window')
  assert.equal(get(b).rateWindow, undefined)
  assert.equal(inject(b, 8000, 'idle', 120), false)
  inject(a, 2100, 'tool_use', null)
  inject(a, 8000, 'working', 170)
  assert.equal(get(a).tps, 30)
  assert.equal(get(a).tpsObservedAt, 2000)
  inject(a, 9000, 'working', 150) // counter rolled back
  assert.equal(get(a).rateWindow.total, 150)
  inject(a, 10000, 'idle', 172)
  assert.equal(get(a).tps, 22)
  inject(a, 20000, 'working', 172, 'another model')
  assert.equal(get(a).tps, null)
  inject(a, 200000, 'idle', 220, 'another model')
  assert.equal(get(a).tps, null)
})

test('CLI forwards raw stdin once and preserves renderer output and exit even if capture fails', () => {
  const input = JSON.stringify(payload('wrapper', 62)) + '\r\n'
  const renderer = 'process.stdin.on("data", b => process.stdout.write(b));process.exitCode=7'
  for (const dir of [store, 'invalid-relative-store']) {
    const child = spawnSync(process.execPath, [script, 'capture', dir, '--', process.execPath, '-e', renderer], { input })
    assert.equal(child.status, 7)
    assert.equal(child.stdout.toString(), input)
  }
  const read = id => JSON.parse(execFileSync(process.execPath, [script, 'read', store, cwd, id], { encoding: 'utf8' }))
  assert.equal(read('wrapper').counts.cacheRead, 62)
  assert.equal(read('unknown'), null)
  const bad = spawnSync(process.execPath, [script, 'capture', store, '--', process.execPath, '-e', 'process.stdout.write("\\x1b[33moriginal\\nline2\\x1b[0m")'], { input: 'invalid json' })
  assert.equal(bad.status, 0)
  assert.equal(bad.stdout.toString(), '\x1b[33moriginal\nline2\x1b[0m')
})

test('read CLI omits unknown data and rejects invalid, large or non-private snapshots', () => {
  const dir = mkdtempSync(join(store, 'read-test-'))
  assert.ok(captureAgyStatusLine(dir, payload('read-only'), 300))
  const [key] = readdirSync(dir)
  const sessionDir = join(dir, key)
  const [name] = readdirSync(sessionDir)
  const file = join(sessionDir, name)
  const clean = JSON.parse(readFileSync(file, 'utf8'))
  const read = () => JSON.parse(execFileSync(process.execPath, [script, 'read', dir, cwd, 'read-only']))
  writeFileSync(file, JSON.stringify({ ...clean, email: 'private@example.invalid',
    counts: { ...clean.counts, message: 'private conversation' } }))
  assert.deepEqual(read(), clean)
  for (const data of ['broken JSON', JSON.stringify({ ...clean, schema: 2 }),
    JSON.stringify({ ...clean, message: 'x'.repeat(4096) }), JSON.stringify({ ...clean, counts: {} })]) {
    writeFileSync(file, data)
    assert.equal(read(), null)
  }
  writeFileSync(file, JSON.stringify(clean))
  if (process.platform !== 'win32') {
    for (const [path, mode] of [[file, 0o600], [sessionDir, 0o700], [dir, 0o700]]) {
      chmodSync(path, mode | 0o044)
      try { assert.equal(read(), null) } finally { chmodSync(path, mode) }
    }
  }
  assert.deepEqual(read(), clean)
})
