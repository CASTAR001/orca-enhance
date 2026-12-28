import test from 'node:test'
import assert from 'node:assert/strict'
import { inflateRawSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { createCheckpoints } from '../plugins/opencode-metrics/src/checkpoints.mjs'
import { createCollector, project } from '../plugins/opencode-metrics/src/collector.mjs'
import { summarize } from '../session-metrics/src/metrics.js'

const scope = { workspaceId: 'w', directory: 'C:\\Work', harness: 'opencode2' }
const msg = i => ({ id: 'm'+i, type: 'assistant', time: { created: i*1000, firstToken: i*1000+10, streamed: i*1000+510, completed: i*1000+520 },
  model: { providerID: 'p', id: 'a' }, tokens: { input: 30, cache: { read: 50, write: 20 }, output: 10, reasoning: 5 },
  finish: 'stop', content: [{ text: 'SECRET-SAMPLE' }] })
function sample(messages, at, complete = true) {
  const rows = messages.map(project)
  return { rows, complete, at, summary: summarize(rows, { complete }) }
}
function memory() {
  const map = new Map(), writes = []
  return { map, writes, get: async k => map.get(k), set: async (k,v) => { writes.push(k); map.set(k,v) } }
}

test('replays, retries, rewind, interrupted work and model boundaries survive worker restart', async () => {
  const storage = memory(), disk = createCheckpoints(storage)
  const rows = [msg(1),{ id: 'boundary', type: 'idle', time:{created: 1600} },msg(2)]
  rows[2].model.id = 'b'
  const a = disk.begin(), b = disk.begin()
  await disk.settle(scope, 's', sample(rows, 3), b)
  await disk.settle(scope, 's', sample(rows.slice(0,1), 2), a)
  await disk.settle(scope, 's', sample(rows, 4), disk.begin())
  assert.equal(storage.writes.length, 1)
  const record = await disk.lookup({ ...scope,directory:'c:/work' },'s')
  assert.equal(record.at,3)
  assert.deepEqual(record.refs.map(x=>x.model),['p/b','p/a'])
  assert.doesNotMatch(inflateRawSync(Buffer.from(record.rows,'base64')).toString(),/SECRET|content/)
  assert.equal(await disk.lookup({ ...scope, workspaceId:'other' }, 's'),undefined)
  assert.equal(await disk.lookup({ ...scope, runtime:'/other/cli' }, 's'),undefined)
  await disk.pending(scope,'s')
  const cold = createCheckpoints(storage)
  assert.equal((await cold.lookup(scope,'s')).pending,true)
  await cold.settle(scope,'s',sample(rows.slice(0,1),5),cold.begin())
  const after = await cold.lookup(scope,'s')
  assert.equal(after.pending,undefined)
  assert.equal(after.summary.totals.input,30)
  assert.deepEqual(after.refs.map(x=>x.model),['p/a'])
})

test('cold incremental reads merge a saved 200-message prefix once, detect gaps and preserve an actual zero',async () => {
  const storage = memory(), disk = createCheckpoints(storage)
  const initial = Array.from({length:200},(_,i)=>msg(i))
  await disk.settle(scope,'s',sample(initial,1),disk.begin())
  const collector=createCollector()
  const updated=msg(200); updated.tokens.cache.read=0
  let pages=0, mode='overlap'
  const client=async (_,path,args)=> {
    if (!path.endsWith('/message')) return {data:{id:'s',location:{directory:scope.directory}}}
    pages++
    if (mode==='undo') return { data:[updated],cursor:{next:null} }
    return { data: mode==='gap'?Array.from({length:40},(_,i)=>msg((args.cursor?460:500)-i)):[updated,...initial.slice(-39).reverse()],
      cursor:{next:args.cursor?'older':'next'} }
  }
  const opts={fullHistory:false,seed:()=>createCheckpoints(storage).seed(scope,'s')}
  const restored=await collector(client,'s',scope.directory,undefined,opts)
  assert.equal(pages,1); assert.equal(restored.complete,true);assert.equal(restored.rows.length,201)
  mode='gap'
  const gap=await collector(client,'s',scope.directory,undefined,opts)
  assert.equal(gap.complete,false);assert.equal(gap.rows.length,80)
  mode='undo'
  const undo=await collector(client,'s',scope.directory,undefined,opts)
  assert.equal(undo.complete,true); assert.equal(undo.summary.hit,0)
})

test('eviction respects the serialized Orca quota and keeps recent readings plus interrupted work', async () => {
  const storage = memory(), disk = createCheckpoints(storage)
  await disk.pending(scope, 'pending')
  for (let i = 0; i < 52; i++) {
    const turns = Array.from({ length: 160 }, (_, j) => {
      const message = msg(j + 1)
      message.id = createHash('sha256').update(i + '/' + j).digest('hex')
      return message
    })
    await disk.settle(scope, 's' + i, sample(turns, i), disk.begin())
  }
  const records = await disk.list(scope)
  assert.equal(records.length, 48)
  assert.ok(records.some(r => r.summary && !r.rows))
  assert.ok((await disk.lookup(scope, 'pending')).pending)
  assert.ok((await disk.lookup(scope, 's51')).rows)
  for (const value of storage.map.values()) assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 235 * 1024)
})

test('a failed write can be retried and incomplete or cancelled turns do not supply a model reference', async () => {
  const storage = memory(), disk = createCheckpoints(storage)
  const original = storage.set
  storage.set = async () => { throw Error('full') }
  await assert.rejects(disk.settle(scope, 's', sample([msg(1)], 1), disk.begin()), /full/)
  assert.equal(await disk.lookup(scope, 's'), undefined)
  storage.set = original
  for (const data of [sample([msg(1)], 2, false), sample([{ ...msg(1), status: 'cancelled' }], 3)]) {
    await disk.settle(scope, 's', data, disk.begin())
    assert.deepEqual((await disk.lookup(scope, 's')).refs, [])
    assert.equal((await disk.lookup(scope, 's')).summary.speed, undefined)
  }
})

test('a short OpenCode page with a next cursor needs one empty page to establish first-turn TPS', async () => {
  const { createSource } = await import('../plugins/opencode-metrics/src/source.mjs')
  const newest = [{ id: 'idle', type: 'idle', time: { created: 3000 } }, msg(2),
    { id: 'start', type: 'user', time: { created: 1000 } }]
  const pages = []
  let older = []
  const client = async (_, route, params) => {
    if (!route.endsWith('/message')) return { data: { id: 's', location: { directory: scope.directory } } }
    pages.push(params.cursor)
    if (!params.cursor) return { data: newest, cursor: { next: 'more' } }
    return { data: older, cursor: { next: older.length ? 'even-older' : null } }
  }
  const source = () => createSource({ clientFactory: () => client, locate: async () => 'test' })
  const read = source(), signal = new AbortController().signal
  const first = await read(scope, 's', signal)
  assert.equal(first.complete, true)
  assert.ok(first.summary.speed.tps > 0)
  assert.equal((await read(scope, 's', signal)).summary.speed.tps, first.summary.speed.tps)
  assert.deepEqual(pages, [undefined, 'more', undefined])
  older = [msg(0)]
  const partial = await source()(scope, 's', signal)
  assert.equal(partial.complete, false)
  assert.equal(partial.summary.speed, undefined)
  assert.equal(pages.length, 5)
})

test('the next focused refresh reuses the full history just fetched in the panel', async () => {
  const { createSource } = await import('../plugins/opencode-metrics/src/source.mjs')
  const rows = Array.from({length:65}, (_,i) => msg(i)).reverse()
  const client = async (_, route, params) => {
    if (!route.endsWith('/message')) return {data:{id:'s',location:{directory:scope.directory}}}
    const cursor = params.cursor ? 40 : 0
    return {data:rows.slice(cursor,cursor+40),cursor:{next:cursor ? null : 'older'}}
  }
  const read = createSource({clientFactory:()=>client, locate:async()=>'test'})
  const signal = new AbortController().signal
  assert.equal((await read(scope,'s',signal)).complete,false)
  assert.equal((await read(scope,'s',signal,true)).rows.length,65)
  const refreshed = await read(scope,'s',signal)
  assert.equal(refreshed.complete,true)
  assert.equal(refreshed.rows.length,65)
})

test('a pre-upgrade summary hides the old last-call denominator until a live read migrates it', async () => {
  const storage = memory(), initial = createCheckpoints(storage)
  const data = sample([msg(1)], 100)
  await initial.settle(scope, 's', data, initial.begin())
  const [key, raw] = [...storage.map][0]
  const records = JSON.parse(raw)
  delete records[0].summary.usage
  records[0].summary.lastHit = 50 / 80
  storage.map.set(key, JSON.stringify(records))
  const upgraded = createCheckpoints(storage)
  const before = await upgraded.lookup(scope, 's')
  assert.equal(before.summary.hit, .5)
  assert.equal(before.summary.lastHit, undefined)
  await upgraded.settle(scope, 's', { ...data, at: 200 }, upgraded.begin())
  const after = await upgraded.lookup(scope, 's')
  assert.equal(after.at, 100)
  assert.equal(after.summary.lastHit, .5)
  assert.deepEqual(after.summary.usage, {
    uncachedInput:30, cacheRead:50, cacheWrite:20, totalInput:100, output:10, reasoning:5
  })
})

test('settlement upgrades legacy snapshots once, retaining compact history after detail eviction', async () => {
  const storage = memory()
  const data = sample([msg(1),{ id:'end',type:'idle',time:{created:1980} },msg(2)],100)
  const old = createCheckpoints(storage)
  await old.settle(scope,'s',data,old.begin())
  const [key,value] = [...storage.map][0]
  const records = JSON.parse(value)
  delete records[0].summary.history
  storage.map.set(key,JSON.stringify(records))
  const upgraded = createCheckpoints(storage)
  await upgraded.settle(scope,'s',data,upgraded.begin())
  await upgraded.settle(scope,'s',data,upgraded.begin())
  assert.equal(storage.writes.length,2)
  const saved = JSON.parse(storage.map.get(key))
  delete saved[0].rows
  storage.map.set(key,JSON.stringify(saved))
  const migrated = await createCheckpoints(storage).lookup(scope,'s')
  assert.equal(migrated.summary.history.length,2)
  assert.deepEqual(migrated.summary.history[0],[2520,.5,.5,15000/520,30,.5])
  assert.ok(!storage.map.get(key).includes('SECRET-SAMPLE'))
})
