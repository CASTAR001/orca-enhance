import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { captureCodexSnapshot } from '../lib/metrics-core/codex-otlp.mjs'
import { rolloutPaths } from '../lib/metrics-core/codex-rollout.mjs'
import { createMetricsBar } from '../lib/metrics-core/status-bar.mjs'
import { exportedReading, watchExport } from '../plugins/opencode-metrics/src/exports.mjs'
import { createCodexSnapshots } from '../lib/metrics-core/codex-snapshots.mjs'
import { codexReceipt } from '../lib/metrics-core/codex-local-usage.mjs'

const epoch = Date.parse('2026-12-07T23:59:40Z')
const uuid = ms => (epoch + ms).toString(16).padStart(12, '0').replace(/^(.{8})/, '$1-') + '-71c3-b333-123456789abc'
const id = uuid(0), replacement = uuid(30000), later = uuid(60000)
const cwd = '/synthetic'
const line = (ordinal, type, payload) => JSON.stringify({
  timestamp: new Date(epoch + ordinal * 1000).toISOString(), ordinal, type, payload
}) + '\n'
const meta = (base, thread = id, directory = cwd) => line(base?.end_ordinal_exclusive || 0, 'session_meta', {
  id: thread, cwd: directory, base_instructions: { text: '合成'.repeat(4000) }, history_mode: 'paginated', history_base: base
})
const boundary = (thread_id, text, ordinal) => ({
  thread_id, end_ordinal_exclusive: ordinal, end_byte_offset: Buffer.byteLength(text)
})
function turn(n, cached, output, sum, accumulated) {
  const turn_id = 'turn-' + n
  return line(n, 'event_msg', { type: 'task_started', turn_id }) +
    line(n + 1, 'event_msg', { type: 'token_count', info: {
      last_token_usage: { input_tokens: 100, cached_input_tokens: cached, output_tokens: output },
      total_token_usage: { input_tokens: n === 1 ? 100 : 200, cached_input_tokens: accumulated, output_tokens: sum }
    } }) + line(n + 2, 'event_msg', { type: 'task_complete', turn_id, duration_ms: 2000 })
}
const first = meta() + turn(1, 80, 20, 20, 80)
const base = boundary(id, first, 4)
const prefix = meta(base) + line(5, 'session_settings', {})

function fixture(t, wal = true, home = mkdtempSync(join(tmpdir(), 'metrics-revert-'))) {
  mkdirSync(home, { recursive: true })
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  const scope = { directory: cwd, harness: 'codex', workspaceId: 'w', metricsDirectory: join(home, 'receipts') }
  const index = join(home, 'state_5.sqlite')
  const db = new DatabaseSync(index)
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    if (db.isOpen) db.close()
    rmSync(home, { recursive: true, force: true })
  })
  if (wal) db.exec('PRAGMA journal_mode=WAL')
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)')
  const select = path => db.prepare('INSERT OR REPLACE INTO threads VALUES(?,?,0)').run(id, path)
  function write(segment, text, thread = id) {
    const path = rolloutPaths(home, thread, segment).at(-1)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    return path
  }
  const old = write(id, first + turn(4, 40, 40, 60, 120))
  select(old)
  const read = () => exportedReading(scope, id)
  const values = () => {
    const row = read()
    return [row.summary.hit, row.sessionHit, row.summary.speed?.tps]
  }
  return { home, index, scope, db, old, read, values, select, write }
}

test('private numeric snapshot resumes only a verified file and never survives a revert or lock', async t => {
  const f = fixture(t, false)
  let raw, writes = 0
  const storage = { get: async () => raw, set: async (_, value) => { raw = value; writes++ } }
  const reload = async () => {
    const snapshots = createCodexSnapshots(storage)
    await snapshots.ready
    const result = codexReceipt(id, cwd, f.home, snapshots)
    await snapshots.settled()
    return result
  }
  const initial = await reload()
  assert.equal(initial.sample.tps, 20)
  assert.equal(writes, 1)
  for (const marker of [id, cwd, f.home, 'turn-4', '合成']) assert.ok(!raw.includes(marker))
  assert.equal((await reload()).restored, true)
  appendFileSync(f.old, line(7,'response_item',{text:'synthetic'}))
  assert.equal((await reload()).sample.lastRequestHit, .4)
  assert.equal(writes, 1)
  f.db.exec('BEGIN EXCLUSIVE')
  assert.equal((await reload()).sample, undefined)
  f.db.exec('ROLLBACK')
  f.select(f.write(replacement, meta(base)))
  assert.equal((await reload()).sample.lastRequestHit, .8)
  f.select(f.write(later, meta()))
  assert.equal((await reload()).sample, undefined)
  f.select(f.old)
  const bad = JSON.parse(raw)
  bad[0][1].usage.current.input = '123'
  raw = JSON.stringify(bad)
  assert.ok(!(await reload()).restored)
  assert.equal(writes, 2)
  f.db.exec('UPDATE threads SET archived=1')
  assert.equal((await reload()).sample, undefined)
})

test('a retained long prefix can recover a turn beyond 1 MiB without using the discarded tail', t => {
  const f = fixture(t)
  const retained = first + line(4, 'response_item', { text: 'x'.repeat(1100000) })
  writeFileSync(f.old, retained + turn(5,40,40,60,120))
  const cutoff = boundary(id,retained,5)
  f.select(f.write(replacement, meta(cutoff)))
  assert.deepEqual(f.values(), [.8,.8,10])
  f.select(f.write(later, meta({ ...cutoff, end_ordinal_exclusive: 6 })))
  assert.deepEqual(f.values(), [null,undefined,undefined])
})

test('storage read failure must not replace snapshots and a fresh request ends restored mode', async t => {
  const f = fixture(t)
  let raw, writes = 0
  const load = async get => {
    const snapshots = createCodexSnapshots({ get, set(_,value) { raw=value; writes++ } })
    await snapshots.ready
    const read = () => codexReceipt(id,cwd,f.home,snapshots)
    read()
    await snapshots.settled()
    return { read, snapshots }
  }
  const failed = await load(() => { throw Error('unavailable') })
  assert.ok(failed.snapshots.failed())
  assert.equal(failed.read().sample.lastRequestHit,.4)
  assert.equal(writes,0)
  await load(() => undefined)
  const { read } = await load(() => raw)
  assert.equal(read().restored,true)
  assert.equal(writes,1)
  const [begin, step] = turn(7,30,20,80,150).split('\n')
  appendFileSync(f.old,begin+'\n'+step+'\n')
  assert.equal(read().restored,false)
  assert.equal(read().sample.lastRequestHit,.3)
  assert.equal(writes,1)
})

test('panel token counts use Codex snapshots, including the retained prefix after undo', t => {
  const f = fixture(t)
  assert.deepEqual(f.read().tokens, {
    current: { input: 100, cached: 40, output: 40 }, total: { input: 200, cached: 120, output: 60 }, lagging: false
  })
  f.select(f.write(replacement, prefix))
  const retained = { input: 100, cached: 80, output: 20 }
  assert.deepEqual(f.read().tokens, { current: retained, total: retained, lagging: false })
})

test('Orca shared runtime follows only a missing exact thread, including live reverts', async t => {
  const profile = mkdtempSync(join(tmpdir(), 'metrics-profile-'))
  const previous = { CODEX_HOME: process.env.CODEX_HOME, ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH }
  process.env.ORCA_USER_DATA_PATH = profile
  const primary = fixture(t, false)
  const shared = fixture(t, true, join(profile, 'codex-runtime-home', 'home'))
  process.env.CODEX_HOME = primary.home
  t.after(() => {
    for (const [key, val] of Object.entries(previous)) {
      if (val === undefined) delete process.env[key]
      else process.env[key] = val
    }
    rmSync(profile, { recursive: true, force: true })
  })
  const next = shared.write(replacement, prefix)
  shared.select(next)
  assert.equal(primary.read().summary.hit, .4)
  primary.db.exec('UPDATE threads SET archived=1')
  assert.equal(primary.read().summary.hit, null)
  primary.db.exec('DELETE FROM threads')
  assert.equal(primary.read().summary.hit, .8)
  assert.equal(exportedReading({ ...primary.scope, directory: '/elsewhere' }, id).summary.hit, null)
  primary.db.exec('BEGIN EXCLUSIVE')
  assert.equal(primary.read().summary.hit, null)
  primary.db.exec('ROLLBACK')
  const change = Promise.withResolvers()
  const stop = watchExport(primary.scope, id, () => change.resolve(primary.read().summary.hit))
  try {
    shared.select(shared.old)
    const timeout = setTimeout(() => change.reject(new Error('runtime change missed')), 5000)
    try { assert.equal(await change.promise, .4) } finally { clearTimeout(timeout) }
  } finally { stop() }
  shared.db.close()
  renameSync(shared.home, join(profile, 'outside'))
  symlinkSync(join(profile, 'outside'), shared.home, 'junction')
  assert.equal(primary.read().summary.hit, null)
})

test('same-ID revert follows the committed WAL pointer, rebinds the watch, and restores older status values', async t => {
  const f = fixture(t)
  const next = f.write(replacement, prefix)
  f.write(later, meta() + turn(1, 90, 180, 180, 90)) // never committed
  const painted = []
  const bar = createMetricsBar({ call: async (_, patch) => painted.push(patch.text) })
  await bar.bind(f.scope, id)
  const paint = () => bar.update(f.scope, id, f.read())
  await paint()
  assert.equal(painted.at(-1), 'Codex · 缓存 40% · TPS ≈ 20')
  let changed
  const stop = watchExport(f.scope, id, () => changed.resolve())
  t.after(stop)
  async function expectUpdate(change, expected, text) {
    changed = Promise.withResolvers()
    const timeout = setTimeout(() => changed.reject(Error('missing watcher update')), 4500)
    try { change(); await changed.promise } finally { clearTimeout(timeout) }
    await paint()
    assert.equal(painted.at(-1), 'Codex · ' + text)
    assert.deepEqual(f.values(), expected)
  }
  f.db.exec('BEGIN')
  f.select(next)
  assert.deepEqual(f.values(), [.4, .6, 20])
  await expectUpdate(() => f.db.exec('COMMIT'), [.8, .8, 10], '缓存 80% · TPS ≈ 10')
  const [start, usage, done] = turn(6, 20, 60, 80, 100).split('\n')
  await expectUpdate(() => appendFileSync(next, start + '\n' + usage + '\n'), [.2, .5, 60], '缓存 20% · TPS ≈ 60')
  await expectUpdate(() => appendFileSync(next, done + '\n'), [.2, .5, 30], '缓存 20% · TPS ≈ 30')
  await expectUpdate(() => f.select(f.write(later, meta(boundary(replacement, prefix, 6)))),
    [.8, .8, 10], '缓存 80% · TPS ≈ 10')
  await expectUpdate(() => f.select(f.write(uuid(90000), meta())), [null, undefined, undefined], '缓存 — · TPS —')
})

test('a discarded OTLP speed cannot return with a later usage-only snapshot', t => {
  const f = fixture(t)
  const record = (ms, tps) => captureCodexSnapshot(f.scope.metricsDirectory, { threadId: id,
    observedAtUnixNano: String(BigInt(epoch + ms) * 1000000n), totalInput: 100, cacheRead: 50, tps })
  record(20000, 123)
  assert.deepEqual(f.values(), [.5, .6, 123])
  assert.equal(f.read().tokens.lagging, true)
  assert.equal(f.read().tokens.total.input, 200)
  assert.equal(f.read().tokens.current.cached, 50)
  f.select(f.write(replacement, meta(base)))
  assert.deepEqual(f.values(), [.8, .8, 10])
  record(35000)
  assert.deepEqual(f.values(), [.5, .8, 10])
  record(40000, 18)
  assert.deepEqual(f.values(), [.5, .8, 18])
  f.select(f.write(later, meta()))
  assert.deepEqual(f.values(), [null, undefined, undefined])
})

test('refuse foreign threads, workspaces, invalid boundaries, missing and incompatible indexes', t => {
  const f = fixture(t)
  const other = uuid(90000)
  const foreign = f.write(other, meta(undefined, other) + turn(1, 70, 50, 50, 70), other)
  f.db.prepare('INSERT INTO threads VALUES(?,?,0)').run(other, foreign)
  assert.deepEqual(f.values(), [.4, .6, 20])
  for (const path of [foreign, f.write(replacement, meta(base, id, '/different')),
    f.write(later, meta({ ...base, end_ordinal_exclusive: 9 })),
    f.write(uuid(91000), meta({ ...base, end_byte_offset: base.end_byte_offset - 1 })),
    f.write(uuid(92000), meta({ ...base, thread_id: other }))]) {
    f.select(path)
    assert.deepEqual(f.values(), [null, undefined, undefined])
  }
  f.select(f.old)
  f.db.exec('UPDATE threads SET archived=1')
  assert.equal(f.read().summary.hit, null)
  f.db.exec('DROP TABLE threads')
  assert.equal(f.read().summary.hit, null)
  f.db.close()
  renameSync(f.index, f.index + '.moved')
  assert.equal(f.read().summary.hit, null)
})

test('a locked index does not replay the original, a closed WAL does not acquire sidecars', t => {
  const f = fixture(t, false)
  f.select(f.write(replacement, meta(base)))
  f.db.exec('BEGIN EXCLUSIVE')
  assert.equal(f.read().summary.hit, null)
  f.db.exec('ROLLBACK')
  f.db.exec('PRAGMA journal_mode=WAL')
  f.db.close()
  const files = readdirSync(f.home)
  assert.deepEqual(f.values(), [.8, .8, 10])
  assert.deepEqual(readdirSync(f.home), files)
})

test('Codex history survives live samples and reloads without logging aborts or discarded turns', async t => {
  const f = fixture(t, false)
  let raw, writes = 0, cache
  const restart = async () => {
    cache = createCodexSnapshots({ get: () => raw, set: (_, data) => { raw = data; writes++ } })
    await cache.ready
  }
  const read = () => exportedReading(f.scope, id, cache)
  const firstTwo = [[epoch+6000,.4,.6,20],[epoch+3000,.8,.8,10]]
  await restart()
  assert.deepEqual(read().history, firstTwo)
  await cache.settled()
  // A pre-history snapshot has no list. Upgrade it once without waiting for a new turn.
  raw = JSON.stringify(JSON.parse(raw).map(entry => entry.slice(0,2)))
  await restart()
  assert.deepEqual(read().history, firstTwo)
  await cache.settled()
  assert.equal(writes,2)
  const [begin, step, finish] = turn(7,30,20,80,150).split('\n')
  appendFileSync(f.old,begin+'\n'+step+'\n')
  assert.equal(read().summary.hit,.3)
  assert.deepEqual(read().history, firstTwo)
  assert.equal(writes,2)
  appendFileSync(f.old,finish+'\n')
  const completed = [[epoch+9000,.3,.75,10],...firstTwo]
  assert.deepEqual(read().history,completed)
  await cache.settled()
  assert.equal(writes,3)
  appendFileSync(f.old,turn(10,25,10,90,175).replace('task_complete','turn_aborted'))
  await restart()
  assert.deepEqual(read().history,completed)
  f.db.exec('BEGIN EXCLUSIVE')
  assert.equal(read().history,undefined)
  f.db.exec('ROLLBACK')
  f.select(f.write(replacement, prefix))
  assert.deepEqual(read().history,firstTwo.slice(1))
  f.select(f.write(later, meta()))
  assert.equal(read().history,undefined)
})

test('older page cannot replace live numbers and persists after restart', async t => {
  const f = fixture(t)
  const gap = line(4,'response_item',{text:'x'.repeat(1100000)})
  writeFileSync(f.old,first+gap+turn(5,40,40,60,120))
  let raw
  const store = { get: () => raw, set: (_, data) => { raw = data } }
  const cache = createCodexSnapshots(store)
  await cache.ready
  const latest = exportedReading(f.scope,id,cache)
  assert.equal(latest.moreHistory,true)
  assert.equal(latest.history.length,1)
  const older = exportedReading(f.scope,id,cache,true)
  assert.deepEqual(older.history,[[epoch+7000,.4,.6,20],[epoch+3000,.8,.8,10]])
  assert.deepEqual(older.summary,latest.summary)
  assert.ok(!older.moreHistory)
  await cache.settled()
  const reload = createCodexSnapshots(store)
  await reload.ready
  assert.deepEqual(exportedReading(f.scope,id,reload).history,older.history)
})

test('history ring caps entries and rejects injected fields, duplicate usage and unmeasurable speed', async t => {
  const f = fixture(t)
  let raw
  const load = async () => {
    const cache = createCodexSnapshots({ get: () => raw, set: (_, data) => { raw = data } })
    await cache.ready
    const result = exportedReading(f.scope,id,cache)
    await cache.settled()
    return result.history
  }
  for (let i=0; i<40; i++) appendFileSync(f.old,turn(7+3*i,0,1,61+i,120))
  const rows = await load()
  assert.equal(rows.length,32)
  assert.deepEqual(rows[0],[epoch+126000,0,.6,.5])
  const json = JSON.parse(raw)
  json[0][2][1].push('untrusted')
  raw = JSON.stringify(json)
  assert.deepEqual(await load(),rows)
  assert.ok(!raw.includes('untrusted'))
  appendFileSync(f.old,turn(127,0,1,100,120))
  assert.deepEqual(await load(),rows)
  appendFileSync(f.old,turn(130,0,1,101,120).replace('"duration_ms":2000','"duration_ms":100'))
  assert.deepEqual((await load())[0],[epoch+132000,0,.6,null])
})

test('cold long conversation recovers a split completion automatically and saves it apart from live TPS', async t => {
  const f = fixture(t)
  const [start, usage, complete] = turn(1,80,20,20,80).split('\n')
  const [live, step] = turn(4,40,40,60,120).split('\n')
  writeFileSync(f.old,meta()+start+'\n')
  truncateSync(f.old,2*1024*1024)
  appendFileSync(f.old,'\n'+usage+'\n'+complete+'\n'+live+'\n')
  truncateSync(f.old,9*1024*1024)
  appendFileSync(f.old,'\n'+step+'\n')
  let raw
  for (let n=0;n<2;n++) {
    const snapshots = createCodexSnapshots({get:()=>raw,set:(_,data)=>{raw=data}})
    await snapshots.ready
    const result = exportedReading(f.scope,id,snapshots)
    assert.deepEqual(result.history,[[epoch+3000,.8,.8,10]])
    assert.equal(result.summary.hit,.4)
    assert.equal(result.summary.speed.tps,40)
    await snapshots.settled()
    assert.equal(JSON.parse(raw)[0][1].finished.tps,10)
  }
})
