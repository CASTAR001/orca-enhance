import test from 'node:test'
import assert from 'node:assert/strict'
import { measurement, mergeHistory, summarize } from '../src/metrics.js'

const prompt = { type: 'user', id: 'u', created: 0 }
const idle = { type: 'idle', id: 'i', created: 10000 }
export function step(id, created, ms, counts, model = 'p/a') {
  const [input, read, write, output, reasoning] = counts
  return { id, type: 'assistant', created, first: created + 100, streamed: created + 100 + ms,
    ended: true, model, usage: { input, read, write, output, reasoning } }
}
const a = step('a', 10, 2000, [20, 70, 10, 100, 20])
const b = step('b', 9000, 1000, [200, 0, 0, 20, 10], 'q/b')

test('aggregate token-weighted hits and duration-weighted visible plus reasoning TPS', () => {
  const r = summarize([prompt, a, b, idle])
  assert.equal(r.hit, 70 / 300)
  assert.equal(r.speed.tps, 50)
  assert.equal(r.speed.includesWait, false)
  assert.deepEqual(r.models, ['p/a', 'q/b'])
  assert.equal(r.totals.output, 120)
})

test('split generation, elapsed time including tools and first-token delay without inventing clocks', () => {
  const r = summarize([prompt,a,b,idle])
  assert.equal(r.timing.generation,50)
  assert.equal(r.timing.turn,150000/(b.streamed-a.created))
  assert.equal(r.timing.ttft,100)
  assert.equal(r.measuredAt,b.streamed)
  const noFirst = summarize([{...a,first:undefined,completed:2510}])
  assert.equal(noFirst.timing.turn,48)
  assert.equal(noFirst.timing.generation,undefined)
  assert.equal(noFirst.timing.ttft,undefined)
  assert.equal(summarize([a,b],{complete:false}).timing,undefined)
})
test('filters use a half-open time range and never report half a turn as its speed', () => {
  assert.equal(summarize([prompt, a, b, idle], { model: a.model }).speed, undefined)
  const r = summarize([prompt, a, b, idle], { since: b.created, until: b.created + 1 })
  assert.equal(r.hit, 0)
  assert.equal(r.speed, undefined)
  assert.equal(summarize([prompt, a], { until: a.created }).counted, 0)
})
test('zero, missing, interrupted and unattributed compaction usage', () => {
  const failed = measurement({ id: 'f', type: 'assistant', error: {}, time: { created: 1 } })
  const compaction = measurement({ id: 'c', type: 'compaction', status: 'completed', time: { created: 2 },
    tokens: { input: 0, cache: { read: 0, write: 0 }, output: 8, reasoning: 2 } })
  const r = summarize([failed, compaction])
  assert.equal(r.missing, 1)
  assert.equal(r.models[0], '?')
  assert.equal(r.compactionTokens, 10)
  assert.equal(r.hit, undefined)
  assert.equal(r.speed, undefined)
})
test('modern idle boundary groups steered prompts; legacy history and first-token fallback', () => {
  const legacy = [{ ...a, first: undefined }]
  assert.equal(summarize(legacy).speed.includesWait, true)
  assert.equal(summarize([a, prompt, b]).speed.tps, 30)
  assert.equal(summarize([prompt, a, { ...prompt, id: 'steer' }, b, idle]).speed.tps, 50)
  assert.equal(summarize([a, { ...b, usage: undefined }, idle]).speed, undefined)
  assert.equal(summarize([a, { ...b, streamed: undefined }, idle]).speed, undefined)
  assert.equal(summarize([a], { complete: false }).speed, undefined)
  const running = summarize([a, idle, prompt, { ...b, ended: false, usage: undefined }], { running: true })
  assert.equal(running.speed.tps, 60)
  assert.equal(running.previous, true)
})
test('a retry snapshot is replaced, replay and truncated live suffix do not resurrect rows', () => {
  assert.deepEqual(mergeHistory([prompt, a, b], [a, a]), [prompt, a])
  const updated = { ...a, usage: b.usage }
  assert.deepEqual(mergeHistory([prompt, a], [updated]), [prompt, updated])
})

test('TUI detail rows use same-model hit changes, weighted call speeds and reported TTFT', () => {
  const result = summarize([prompt, a, b])
  assert.equal(result.lastHit, 0)
  assert.equal(result.hitChange, undefined)
  assert.equal(result.average, 50)
  assert.equal(result.ttft, 100)
  assert.deepEqual(result.recentRates,[60,30])
  const same = summarize([a,{...b,model:a.model}])
  assert.equal(same.hitChange, -70/100)
  assert.equal(summarize([a,step('empty',9000,100,[0,0,0,4,0])]).lastHit, undefined)
  assert.equal(summarize([]).average, undefined)
})

test('history separates the final request, token-weighted totals, generation and elapsed speed', () => {
  const c = step('c',12000,1000,[0,100,0,20,10])
  const rows = [prompt,a,b,idle,prompt,c,idle]
  const history = summarize(rows).history
  assert.deepEqual(history, [
    [c.streamed,1,170/400,30000/1100,30,1],
    [b.streamed,0,70/300,150000/(b.streamed-a.created),50,70/300]
  ])
  assert.deepEqual(summarize(rows,{complete:false}).history,[[c.streamed,1,170/400,30000/1100,30,1]])
  assert.equal(summarize(rows,{model:'p/a'}).history.length,1)
  assert.equal(summarize(rows,{since:1000}).history.length,1)
  const live = {...c,ended:false,streamed:undefined}
  assert.deepEqual(summarize([...rows,prompt,live],{running:true}).history,history)
  for (const bad of [{failed:true},{intermediate:true},{ended:false},{usage:undefined}]) {
    assert.deepEqual(summarize([...rows,prompt,{...c,...bad},idle]).history,history)
  }
})

test('history retains true zeroes and nulls and caps completed turns in server order', () => {
  const rows = Array.from({length:50},(_,i) => [
    prompt, step('t'+i,1000*i,200,[10,0,0,1,0]),idle
  ]).flat()
  const h = summarize(rows).history
  assert.equal(h.length,32)
  assert.deepEqual(h[0],[49300,0,0,null,5,0])
  assert.equal(h.at(-1)[0],18300)
  const legacy = summarize([prompt,{...a,first:undefined},prompt,b]).history
  assert.equal(legacy[1][4],null)
  assert.equal(legacy[1][3],120000/2100)
  assert.deepEqual(summarize([a,b],{complete:false}).history,[])
  const compact={...b,type:'compaction'}
  assert.equal(summarize([a,idle,compact,prompt,a,idle]).history[0][2],140/400)
})
