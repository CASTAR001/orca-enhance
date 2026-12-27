import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { readLocalCodexUsage, watchLocalCodexUsage } from '../lib/metrics-core/codex-local-usage.mjs'

const id = '01a24e4c-98b9-7000-8000-000000000001'
const cwd = '/project'
const head = (dir = cwd) => JSON.stringify({ type: 'session_meta', payload: { id, cwd: dir, base_instructions: { text: 'x'.repeat(12000) } } })
const count = (cached, input = 120) => JSON.stringify({ timestamp: '2026-12-07T02:19:36.000Z', type: 'event_msg', payload: {
  type: 'token_count', info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached },
    total_token_usage: { input_tokens: 240, cached_input_tokens: 120 } } } })
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'codex-local-cache-'))
  const file = join(home,'sessions','2026','12','07','rollout-2026-12-07T02-19-32-'+id+'.jsonl')
  mkdirSync(dirname(file),{recursive:true})
  return { home,file,read:()=>readLocalCodexUsage(id,cwd,home) }
}

test('Codex last request and cumulative usage survive unrelated content, partial writes and reloads', () => {
  const f = fixture()
  writeFileSync(f.file,head()+'\n'+count(24)+'\n')
  assert.deepEqual(f.read(), { lastRequestHit: .2, sessionHit: .5, observedAt: Date.parse('2026-12-07T02:19:36Z'),
    current: { input: 120, cached: 24, output: null }, total: { input: 240, cached: 120, output: null } })
  appendFileSync(f.file,JSON.stringify({type:'response_item',text:count(100)})+'\n'+count(84))
  assert.equal(f.read().lastRequestHit,.2)
  appendFileSync(f.file,'\n'+count(-1)+'\n'+count(121)+'\n'+count(0,0)+'\n')
  assert.equal(f.read().lastRequestHit,.7)
  appendFileSync(f.file,count(0)+'\n')
  assert.equal(f.read().lastRequestHit,0)
  assert.equal(readLocalCodexUsage(id,'/different',f.home),undefined)
  writeFileSync(f.file,head('/different')+'\n'+count(12)+'\n')
  assert.equal(f.read(),undefined)
})

test('Codex refuses a filename with a different thread header and linked rollout files', () => {
  const f = fixture()
  writeFileSync(f.file,head().replace(id,'01a24e4c-98b9-7000-8000-000000000002')+'\n'+count(50)+'\n')
  assert.equal(f.read(),undefined)
  const link = fixture()
  if (process.platform !== 'win32') {
    symlinkSync(f.file,link.file)
    assert.equal(link.read(),undefined)
  }
  assert.equal(readLocalCodexUsage('../../secret',cwd,f.home),undefined)
})

test('a selected Codex conversation gets its first use without reopening the monitor', async () => {
  const f = fixture()
  const change = Promise.withResolvers()
  const stop = watchLocalCodexUsage(id, cwd, ({ sample }) => { if (sample) change.resolve(sample) }, f.home)
  const timeout = setTimeout(()=>change.reject(Error('missing update')),3500)
  try {
    writeFileSync(f.file,head()+'\n'+count(90)+'\n')
    assert.equal((await change.promise).lastRequestHit,.75)
  } finally {clearTimeout(timeout);stop()}
})

test('Codex speed uses the matched turn duration and monotonic output including reasoning once', () => {
  const f = fixture(), ts = t => new Date(t).toISOString()
  const event = (t, type, fields) => JSON.stringify({ timestamp: ts(t), type: 'event_msg', payload: { type, ...fields } }) + '\n'
  const usage = (t, output, last) => event(t, 'token_count', { info: {
    total_token_usage: { output_tokens: output, input_tokens: 120, cached_input_tokens: 60 },
    last_token_usage: { output_tokens: last, reasoning_output_tokens: 5, input_tokens: 100, cached_input_tokens: 70 }
  } })
  const append = text => appendFileSync(f.file,text)
  writeFileSync(f.file,head()+'\n'+usage(1000,100,15)+event(2000,'task_started',{turn_id:'one'}))
  append(usage(3000,120,20)); assert.equal(f.read().tps,20)
  append(usage(3200,120,20)+usage(4000,150,30))
  assert.equal(f.read().tps,25)
  const done = event(4510,'task_complete',{turn_id:'one',last_agent_message:'filler'.repeat(2000),duration_ms:2500,time_to_first_token_ms:80})
  append(done.slice(0,-1)); assert.equal(f.read().tpsBasis,'turn-progress')
  append('\n');assert.equal(f.read().tps,20);assert.equal(f.read().tpsBasis,'turn-average')
  append(event(7000,'task_started',{turn_id:'two'})+usage(9000,230,80));assert.equal(f.read().tps,40)
  append(event(9100,'turn_aborted',{turn_id:'two'}));assert.equal(f.read().tps,20)
  append(event(10000,'task_started',{turn_id:'three'})+usage(11000,255,25)+event(13000,'task_complete',{turn_id:'foreign'}))
  assert.equal(f.read().tps,20)
  const cold = fixture()
  writeFileSync(cold.file,head()+'\n'+usage(1000,100,15)+usage(3000,140,40))
  assert.equal(cold.read().tps,20);assert.equal(cold.read().tpsBasis,'request-interval')
})

test('a long cold turn crosses 1 MiB without mistaking embedded text for usage', () => {
  const f = fixture()
  const event = (seconds, type, payload) => JSON.stringify({ timestamp: new Date(seconds * 1000).toISOString(),
    ordinal: seconds, type: 'event_msg', payload: { type, ...payload } }) + '\n'
  const count = (seconds, sum, step) => event(seconds, 'token_count', { info: {
    total_token_usage: { output_tokens: sum }, last_token_usage: { output_tokens: step }
  } })
  const tool = JSON.stringify({ type: 'response_item', body: JSON.parse(count(3, 900, 900)), pad: 'x'.repeat(1048576) })
  writeFileSync(f.file, head() + '\n' + event(1, 'task_started', { turn_id: 'outside' }) + tool + '\n' + count(4, 100, 40))
  assert.equal(f.read().tps, 40 / 3)
  assert.equal(f.read().tpsBasis, 'turn-progress')
  appendFileSync(f.file, count(6, 130, 30) + event(7, 'task_complete', { turn_id: 'outside' }))
  assert.equal(f.read().tps, 70 / 6)
  assert.equal(f.read().tpsBasis, 'turn-average')
  appendFileSync(f.file, event(10, 'task_started', { turn_id: 'inside' }) + count(11, 150, 20) +
    event(14, 'task_complete', { turn_id: 'inside' }))
  assert.equal(f.read().tps, 5)
  assert.equal(f.read().tpsStartedAt, 10000)
  assert.equal(f.read().tpsBasis, 'turn-average')
})

test('cold recovery reads past a long tail but does not scan an unbounded history', () => {
  const f = fixture()
  writeFileSync(f.file, head() + '\n' + count(90) + '\n')
  truncateSync(f.file, 1200000)
  appendFileSync(f.file, '\n')
  assert.equal(f.read().lastRequestHit, .75)
  const cold = fixture()
  writeFileSync(cold.file, head() + '\n' + count(90) + '\n')
  truncateSync(cold.file, 9 * 1024 * 1024)
  appendFileSync(cold.file, '\n')
  assert.equal(cold.read(), undefined)
})

test('context uses latest model window, not lifetime totals, and TTFT requires a matched valid duration', () => {
  const f = fixture()
  const line = (s,payload) => JSON.stringify({ timestamp: new Date(s*1000).toISOString(), type:'event_msg', payload }) + '\n'
  const usage = { type:'token_count', info: { model_context_window: 256000,
    last_token_usage: { input_tokens: 100000, cached_input_tokens: 90000, output_tokens: 100, total_tokens: 100100 },
    total_token_usage: { input_tokens: 4000000, cached_input_tokens: 3100000, output_tokens: 3000, total_tokens: 4003000 } } }
  writeFileSync(f.file, head()+'\n'+line(1,{type:'task_started', turn_id:'a'})+line(2,usage)+
    line(3,{type:'task_complete',turn_id:'a',duration_ms:2000,time_to_first_token_ms:310}))
  assert.deepEqual(f.read().context, { used:100100, limit:256000, at:2000 })
  assert.equal(f.read().ttft,310)
  assert.equal(f.read().tps,50)
  appendFileSync(f.file,line(3.5,usage))
  assert.equal(f.read().observedAt,2000)
  assert.equal(f.read().context.at,2000)
  appendFileSync(f.file,line(4,{type:'context_compacted'}))
  assert.equal(f.read().context,undefined)
  delete usage.info.model_context_window
  appendFileSync(f.file,line(5,usage))
  assert.equal(f.read().context,undefined)
})
