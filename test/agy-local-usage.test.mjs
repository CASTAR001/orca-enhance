import { test } from 'node:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { listedNativeAgy, readLocalAgyUsage, watchLocalAgyUsage, readAgyPanelUsage } from '../lib/metrics-core/agy-local-usage.mjs'

const id = '12345678-1234-4123-8123-123456789abc'
const at = '2026-12-07T08:55:53Z'
const planner = (changes = {}) => JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
  created_at: at, model: 'gemini-3.1-pro-low', input_tokens: 48, cache_read_tokens: 16, ...changes, content: 'fixture' })
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy-reply-hit-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
  mkdirSync(dirname(file), { recursive: true })
  return { home, file, read: () => readLocalAgyUsage(id, home, undefined, '') }
}

test('AGY panel counts each finished model request, ignores tool payloads and incomplete lines, and resets on rewrite', async t => {
  const f = fixture(t)
  const signal = new AbortController().signal
  const read = () => readAgyPanelUsage(id, signal, undefined, f.home, '')
  const first = planner({ step_index: 1, output_tokens: 8, tool_calls: [{ text: 'x'.repeat(1200000) }] })
  const second = planner({ step_index: 3, input_tokens: 12, cache_read_tokens: 24, output_tokens: 0 })
  writeFileSync(f.file, first+'\n'+JSON.stringify({ type:'TOOL_RESULT', content: planner() })+'\n'+second)
  assert.deepEqual((await read()).tokens.total, { input:64, cached:16, output:8 })
  appendFileSync(f.file, '\n')
  const data = await read()
  assert.equal(data.sessionHit, .4)
  assert.deepEqual(data.tokens.current, { input:36, cached:24, output:0 })
  assert.deepEqual(data.tokens.total, { input:100, cached:40, output:8 })
  assert.equal(data.tokens.partial, false)
  assert.ok(!JSON.stringify(data).includes('fixture'))
  appendFileSync(f.file,first+'\n')
  assert.equal((await read()).tokens.partial,true)
  assert.equal((await read()).tokens.total.input,100)
  assert.deepEqual((await read()).tokens.current, data.tokens.current)
  writeFileSync(f.file, planner()+'\n')
  assert.deepEqual((await read()).tokens.total, { input:64, cached:16, output:null })
  writeFileSync(f.file, planner({input_tokens:{toString:null}, output_tokens:0})+'\n')
  assert.deepEqual((await read()).tokens.total, { input:null, cached:16, output:0 })
  await assert.rejects(readAgyPanelUsage(id, AbortSignal.abort(), undefined, f.home, ''), {name:'AbortError'})
})

test('only the latest completed model reply supplies the hit, including explicit zero or full cache', t => {
  const f = fixture(t)
  writeFileSync(f.file, planner() + '\n' + JSON.stringify({ type: 'USER_INPUT', content: planner({ cache_read_tokens: 0 }) }) + '\n')
  assert.deepEqual(f.read(), { hit: .25, at: Date.parse(at) })
  appendFileSync(f.file, planner({ input_tokens: 16, cache_read_tokens: 48 }))
  assert.equal(f.read().hit, .25)
  appendFileSync(f.file, '\n' + planner({ status: 'RUNNING', cache_read_tokens: 30 }) + '\n')
  assert.equal(f.read().hit, .75)
  for (const [input, cached, expected] of [[100, 0, 0], [0, 100, 1], [0, 0, null],
    [64, undefined, null], [undefined, 64, null], [64, -1, null], [64, '1', null],
    [Number.MAX_SAFE_INTEGER, 1, null]]) {
    appendFileSync(f.file, planner({ input_tokens: input, cache_read_tokens: cached }) + '\n')
    assert.equal(f.read().hit, expected)
  }
  appendFileSync(f.file, planner({ model: 'other-provider' }) + '\n')
  assert.equal(f.read().hit, null)
})

test('reads only the identified file with bounded work and refuses redirection', t => {
  const f = fixture(t), other = fixture(t)
  assert.equal(f.read(), undefined)
  writeFileSync(f.file, planner() + '\n' + 'x'.repeat(2 ** 20) + '\n')
  assert.equal(f.read(), undefined)
  appendFileSync(f.file, planner() + '\n')
  assert.equal(f.read().hit, .25)
  assert.equal(readLocalAgyUsage('../' + id, f.home, undefined, ''), undefined)
  if (process.platform !== 'win32') {
    symlinkSync(f.file, other.file)
    assert.equal(other.read(), undefined)
  }
  const row = { harness: 'antigravity', sessionId: id }
  for (const [list, expected] of [[[row], true], [[row, row], false], [[{ ...row, terminalId: 't' }], false],
    [[{ ...row, harness: 'codex' }], false], [[], false]])
    assert.equal(listedNativeAgy({ directory: '/project', candidates: list }, id), expected)
})

test('selected AGY transcript can be created or replaced after binding', { timeout: 8000 }, async t => {
  const f = fixture(t)
  let changed = Promise.withResolvers()
  const stop = watchLocalAgyUsage(id, () => { const row = f.read(); if (row) changed.resolve(row.hit) }, f.home, undefined, '')
  t.after(stop)
  writeFileSync(f.file, planner() + '\n')
  assert.equal(await changed.promise, .25)
  changed = Promise.withResolvers()
  rmSync(f.file)
  writeFileSync(f.file, planner({ input_tokens: 8, cache_read_tokens: 8 }) + '\n')
  assert.equal(await changed.promise, .5)
})

test('isolated Orca slots bind both IDs, ignore stale global copies, and watch first publication', { timeout: 8000 }, async t => {
  const f = fixture(t)
  const profile = join(f.home, 'orca-profile')
  const chatA = '02345678-1234-4123-8123-123456789abc'
  const chatB = '12345678-1234-4123-8123-123456789abd'
  const slot = chat => join(profile, 'agy-sessions', createHash('sha256').update(chat).digest('hex').slice(0, 32))
  const file = chat => join(slot(chat), 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
  const read = chat => readLocalAgyUsage(id, f.home, chat, profile)
  mkdirSync(profile)
  writeFileSync(f.file, planner() + '\n')
  assert.equal(read(chatA).hit, .25)
  mkdirSync(dirname(file(chatB)), { recursive: true })
  writeFileSync(file(chatB), planner({ input_tokens: 16, cache_read_tokens: 48 }) + '\n')
  assert.equal(read(chatB).hit, .75)
  assert.equal(read(chatA), undefined)
  assert.equal(read(undefined), undefined)
  assert.equal(read('../' + chatB), undefined)
  const changed = Promise.withResolvers()
  const stop = watchLocalAgyUsage(id, () => {
    if (read(chatA)?.hit === .5) changed.resolve()
  }, f.home, chatA, profile)
  t.after(stop)
  mkdirSync(dirname(file(chatA)), { recursive: true })
  writeFileSync(file(chatA), planner({input_tokens: 32, cache_read_tokens: 32}) + '\n')
  await changed.promise
  assert.equal(read(chatB).hit, .75)
  if (process.platform !== 'win32') {
    rmSync(slot(chatA), {recursive:true})
    symlinkSync(slot(chatB), slot(chatA))
    assert.equal(read(chatA), undefined)
  }
})
