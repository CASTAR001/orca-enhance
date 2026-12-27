import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apiArguments, createClient, executable, readScope, sameDirectory } from '../lib/opencode.mjs'
import { createCollector, project } from '../plugins/opencode-metrics/src/collector.mjs'

const workspace = { id: 'w', path: '/project', hostId: 'local' }
const context = { workspaceId: 'w', displayName: 'Project' }
const agent = { agent: 'opencode2', sessionId: 'session-1', title: 'Test', state: 'working' }
const abort = () => new AbortController().signal
const message = (id, tokens, extra = {}) => ({ id, type: 'assistant', time: { created: 1000, firstToken: 2000, streamed: 4000, completed: 4100 },
  model: { providerID: 'test', id: 'model' }, content: [], tokens: tokens || { input: 30, output: 80, reasoning: 20, cache: { read: 60, write: 10 } }, finish: 'stop', ...extra })
const session = { data: { id: 'session-1', title: 'Test', location: { directory: '/project' } } }

test('a pending user message or unfinished accounting cannot finalize the previous OpenCode reply', async () => {
  const previous = message('prior')
  const user = { id: 'ask', type: 'user', time: { created: 4500 } }
  const next = message('new', null, { time: { created: 4600, firstToken: 4750, streamed: 6500 }, finish: undefined })
  let latest = [user,previous]
  const client = async (_, route) => route.endsWith('/message') ? { data: latest, cursor: { next: null } } : session
  const read = createCollector()
  const sample = () => read(client, 'session-1', '/project', abort())
  assert.equal((await sample()).running,true)
  latest = [next,user,previous]
  const before = await sample()
  assert.equal(before.running,true)
  assert.equal(before.estimate,null)
  next.time.completed = 6700
  const done = await sample()
  assert.equal(done.running,false)
  assert.equal(done.summary.measuredAt,6700)
})

test('bridge has a read-only route allowlist and uses executable arguments without a shell', async () => {
  assert.throws(() => apiArguments('post', '/api/session'), /读取范围/)
  assert.throws(() => apiArguments('get', '/api/config'), /读取范围/)
  assert.throws(() => apiArguments('get', '/api/session/..'), /读取范围/)
  assert.throws(() => apiArguments('get', '/api/session', {}, { value: 1 }), /读取范围/)
  let call
  const client = createClient('/Applications/Open Code/cli', '/project', (...args) => { call = args; args.at(-1)(null, '{"data":[]}') })
  await client('get', '/api/session', { directory: '/a/$(test)' })
  assert.equal(call[0], '/Applications/Open Code/cli')
  assert.deepEqual(call[1], ['api', 'get', '/api/session?directory=%2Fa%2F%24%28test%29'])
  assert.equal(call[2].shell, false); assert.equal(call[2].windowsHide, true)
  assert.equal(call[2].env.NODE_OPTIONS, undefined)
  await assert.rejects(executable('opencode --flag'), /完整路径/)
  await assert.rejects(executable('C:\\tools\\opencode.cmd'), /opencode.exe/)
  assert.equal(await executable('', 'win32'), 'opencode.exe')
  assert.ok(sameDirectory('C:\\Work\\Project\\', 'c:/work/project'))
  assert.ok(!sameDirectory('/Project', '/project'))
})

test('scope lookup rejects a workspace switch during asynchronous host reads', async () => {
  let contexts = 0
  const host = { call: async name => {
    if (name === 'workspace.readContext') return ++contexts === 1 ? context : { workspaceId: 'other' }
    if (name === 'workspace.list') return { workspaces: [workspace] }
    return { agents: [agent] }
  } }
  await assert.rejects(readScope(host, abort()), /工作区已切换/)
})

test('collector paginates, reuses measurements, replaces an undone suffix, and calculates weighted cache and settled TPS', async () => {
  let round = 0
  const idle = { id: 'idle', type: 'idle', time: { created: 0 } }
  const m1 = message('m1'), m2 = message('m2', { input: 0, output: 5, reasoning: 0, cache: { read: 100, write: 0 } })
  const pages = [
    { data: [m2], cursor: { next: 'older' } }, { data: [m1, idle], cursor: { next: null } },
    { data: [m1, idle], cursor: { next: null } }
  ]
  const client = async (method, path) => path.endsWith('/message') ? pages[round++] : session
  const collect = createCollector()
  const first = await collect(client, 'session-1', '/project', abort())
  assert.equal(first.summary.hit, 160 / 200)
  assert.equal(first.summary.turnHit, 160 / 200)
  assert.equal(first.summary.speed.tps, 105 / 4)
  const second = await collect(client, 'session-1', '/project', abort())
  assert.deepEqual(second.rows.map(row => row.id), ['idle', 'm1'])
  assert.equal(second.summary.hit, .6)
  assert.equal(second.summary.speed.tps, 50)
  assert.equal(second.complete, true)
})

test('collector rejects repeated cursors, wrong locations and malformed tokens without publishing fabricated values', async () => {
  const collect = createCollector()
  const repeated = async (_, path) => path.endsWith('/message') ? { data: [message('m')], cursor: { next: 'again' } } : session
  await assert.rejects(collect(repeated, 'session-1', '/project', abort()), /重复/)
  const missing = project(message('m', { input: 2, cache: {} }))
  assert.equal(missing.usage, undefined)
  assert.throws(() => project({ id: 'x' }), /结构/)
  const wrong = async () => ({ data: { ...session.data, location: { directory: '/elsewhere' } } })
  await assert.rejects(collect(wrong, 'session-1', '/project', abort()), /不属于/)
})

test('collector discards aborted samples and never counts tool results as streaming output', async () => {
  const controller = new AbortController(), collect = createCollector()
  const client = async (_, path) => {
    if (!path.endsWith('/message')) return session
    controller.abort(new Error('changed'))
    return { data: [message('m')], cursor: { next: null } }
  }
  await assert.rejects(collect(client, 'session-1', '/project', controller.signal), /changed/)
  const generating = message('live', undefined, { time: { created: Date.now() - 2000, firstToken: Date.now() - 1000 },
    content: [{ type: 'text', text: 'abcd'.repeat(100) }, { id: 'tool', type: 'tool', state: { status: 'completed', output: 'x'.repeat(5000) } }] })
  const runningClient = async (_, path) => path.endsWith('/message') ? { data: [generating], cursor: { next: null } } : session
  const sample = await createCollector()(runningClient, 'session-1', '/project', abort())
  assert.equal(sample.estimate, null)
  assert.equal(sample.running, true)
})
