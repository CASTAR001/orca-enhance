import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureAgyStatusLine } from '../lib/metrics-core/agy-statusline.mjs'
import { captureCodexSnapshot } from '../lib/metrics-core/codex-otlp.mjs'
import { startMetrics } from '../plugins/opencode-metrics/src/worker.mjs'

function harness(saved = new Map()) {
  const commands = new Map(), events = new Map(), handlers = new Map(), posts = [], statuses = []
  const state = { context: { workspaceId: 'w', displayName: 'Project' },
    workspaces: [{ id: 'w', hostId: 'local', path: '/project' }],
    agents: [{ agent: 'opencode2', sessionId: 's', title: 'OpenCode' }] }
  const disposable = () => ({ dispose() {} })
  return { state, commands, events, handlers, posts, statuses, saved, orca: {
    commands: { register(name, fn) { commands.set(name, fn); return disposable() } },
    storage: { get: async k => saved.get(k), set: async (k, v) => saved.set(k, structuredClone(v)) },
    events: { on(name, handler) { events.set(name, handler); return disposable() } },
    settings: { onDidChange: disposable, get: async () => ({}) },
    panels: { handle(name, handler) { handlers.set(name, handler); return disposable() }, post(name, data) { posts.push({ name, data }) } },
    host: { call: async (name, input) => {
      if (name === 'workspace.readContext') return state.context
      if (name === 'workspace.list') return { workspaces: state.workspaces }
      if (name === 'agents.list') return { agents: state.agents }
      if (name === 'statusBar.update') { statuses.push(input); return { ok: true } }
    } }
  } }
}
// The production panel bridge checks structured-cloned responses against z.json().
async function request(h, name, input = {}) {
  const output = await h.handlers.get(name)(input, { signal: new AbortController().signal })
  assert.deepEqual(output, JSON.parse(JSON.stringify(output)), name + ' must return a JSON value')
  return output
}
const info = { data: { id: 's', title: 'Test', location: { directory: '/project' } } }
const page = { data: [{ id: 'idle', type: 'idle', time: { created: 500 } }], cursor: { next: null } }

test('a unique local agent is inferred; the panel shares its read and unrelated events add no reads', async () => {
  const h = harness(), reads = []
  const dispose = startMetrics(h.orca, { locate: async () => 'test', clientFactory: () => async (_, path) => {
    reads.push(path); return path.endsWith('/message') ? page : info
  } })
  try {
    assert.deepEqual(reads, [])
    const sample = await request(h, 'sample')
    assert.equal(sample.hasData, true)
    assert.equal(sample.running, false)
    assert.ok(!Object.hasOwn(sample, 'rows'))
    for (const id of ['B', 'C']) h.events.get('agent.status.changed')({ workspaceListId: 'w', sessionId: id })
    assert.deepEqual(h.posts.map(event => event.name), ['focus-changed', 'roster-changed', 'roster-changed'])
    await request(h, 'roster')
    assert.deepEqual(reads, ['/api/session/s', '/api/session/s/message'])
    assert.equal(h.statuses.at(-1).visible, true)
    assert.ok(h.statuses.every(status => status.text === '缓存 — · TPS —'))
    h.state.agents = [{ agent: 'claude', sessionId: 'c' }]
    h.events.get('workspace.changed')({})
    assert.ok(!(await request(h, 'filter')).hasData)
    assert.equal((await request(h, 'sample')).scope.eligible, false)
    assert.equal(reads.length, 2)
  } finally { dispose() }
})

test('late completion after switching workspace is discarded', async () => {
  const h = harness()
  let release, entered
  const started = new Promise(resolve => { entered = resolve })
  const dispose = startMetrics(h.orca, { locate: async () => 'test', clientFactory: () => async (_, path) => {
    if (!path.endsWith('/message')) return info
    entered(); await new Promise(resolve => { release = resolve }); return page
  } })
  try {
    const pending = request(h, 'sample')
    await started
    h.state.context = null
    h.events.get('workspace.changed')({})
    release()
    assert.deepEqual(await pending, { cancelled: true })
    assert.ok(!(await request(h, 'filter')).hasData)
  } finally { release?.(); dispose() }
})

test('cold open uses only a settled local projection, and new or archived conversations keep distinct identities', async () => {
  const h = harness()
  h.state.context.activeAgent = null // An editor has no active chat. Inspect a named row explicitly.
  const tap = []
  const msg = { id: 'step', type: 'assistant', model: { providerID: 'p', id: 'model' },
    time: { created: 10, firstToken: 100, streamed: 2100, completed: 2200 }, finish: 'stop',
    tokens: { input: 20, cache: { read: 60, write: 20 }, output: 80, reasoning: 20 },
    content: [{ type: 'text', text: 'private fixture text' }] }
  let offline = false
  const options = { locate: async () => { tap.push('CLI'); return 'mock' },
    clientFactory: () => async (_, path) => {
      tap.push(path)
      if (offline) throw Error('disconnected')
      return path.endsWith('/message') ? { data: [msg], cursor: { next: null } } : info
    } }
  let dispose = startMetrics(h.orca, options)
  const cold = { localOnly: true }
  const inspect = (opts = {}) => request(h, 'sample', { ...opts, pin: false,
    choice: { workspaceId: 'w', agentId: h.state.agents[0].sessionId } })
  try {
    assert.equal((await inspect(cold)).waiting, true)
    assert.equal(tap.length, 0)
    assert.equal((await inspect()).summary.speed.tps, 50)
    dispose(); dispose = startMetrics(h.orca, options)
    const reads = tap.length
    const restored = await inspect(cold)
    assert.equal(restored.persisted, true)
    assert.equal(restored.summary.hit, .6)
    assert.equal(restored.summary.speed.tps, 50)
    assert.equal((await request(h, 'filter', { model: 'p/model' })).filtered.hit, .6)
    assert.equal(tap.length, reads)
    h.state.agents[0].sessionId = 'new'
    const fresh = await inspect(cold)
    assert.equal(fresh.waiting, true)
    assert.deepEqual(fresh.references.map(r => [r.model,r.tps]), [['p/model',50]])
    assert.equal(fresh.summary, undefined)
    h.state.agents[0].agent = 'opencode'
    assert.deepEqual((await inspect(cold)).references, [])
    h.state.agents = []
    const history = await request(h, 'sample', cold)
    assert.equal(history.archives.length, 1)
    const archived = await request(h, 'sample', { ...cold, archive: { ...history.archives[0], workspaceId: 'w' } })
    assert.equal(archived.archived, true)
    assert.equal(archived.summary.speed.tps, 50)
    assert.equal(tap.length, reads)
    h.state.agents = [{ agent: 'opencode2', sessionId: 's', state: 'done' }]
    offline = true
    const fallback = await inspect()
    assert.ok(fallback.warning)
    assert.equal(fallback.at, restored.at)
    assert.equal(fallback.summary.hit, .6)
  } finally { dispose() }
})

test('selecting a session reads on a miss, reuses its snapshot, and never publishes another session or a filtered rate', async () => {
  const h = harness()
  h.state.agents = ['A', 'B', 'C'].map(id => ({ agent: 'opencode2', sessionId: id, title: id }))
  let offline = false, reads = 0
  const dispose = startMetrics(h.orca, { locate: async () => 'mock', clientFactory: () => async (_, path) => {
    reads++
    if (offline) throw Error('offline')
    const id = path.split('/')[3], title = '对话 ' + id
    if (!path.endsWith('/message')) return { data: { id, title, location: { directory: '/project' } } }
    const hit = id === 'A' ? 60 : 0
    return { data: [{ type: 'assistant', id: 'm', model: { providerID: 'p', id: 'test' },
      time: { created: 100, firstToken: 110, streamed: 1110, completed: 1110 }, finish: 'stop',
      tokens: { input: 100 - hit, output: id === 'A' ? 50 : 25, reasoning: 0, cache: { read: hit, write: 0 } }
    }], cursor: { next: null } }
  } })
  const choose = (id, localOnly = true) => request(h, 'sample', { localOnly, choice: { workspaceId: 'w', agentId: id } })
  const bar = () => h.statuses.at(-1)
  try {
    await request(h, 'sample', { localOnly: true })
    assert.equal(reads, 0)
    await choose('A')
    assert.equal(bar().text, '缓存 60% · TPS 50')
    assert.equal(bar().visible, true)
    assert.match(bar().tooltip, /对话 A/)
    const calls = reads
    assert.ok((await choose('A')).persisted)
    assert.equal(reads, calls)
    await request(h, 'filter', { since: 999999 })
    assert.equal(bar().text, '缓存 60% · TPS 50')
    await choose('B')
    assert.equal(bar().text, '缓存 0% · TPS 25')
    h.events.get('workspace.changed')({ context: { workspaceId: 'w' } })
    assert.equal(bar().text, '缓存 0% · TPS 25')
    offline = true
    assert.ok((await choose('C')).error)
    assert.equal(bar().text, '缓存 — · TPS —')
    assert.match(bar().tooltip, /手动固定.*C.*读取失败/)
    assert.ok((await choose('B', false)).warning)
    assert.equal(bar().text, '缓存 0% · TPS 25')
    const restore = await request(h, 'sample', { localOnly: true, archive: { workspaceId: 'w', harness: 'opencode2', id: 'A' }, choice: { workspaceId: 'w' } })
    assert.ok(restore.archived && restore.barBound)
    assert.equal(bar().text, '缓存 60% · TPS 50')
    h.events.get('workspace.changed')({ context: null })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(bar().text, '缓存 — · TPS —')
    assert.equal(bar().visible, false)
    assert.equal(bar().tooltip, '')
    const beforeReturn = reads
    assert.ok((await choose('A')).persisted)
    assert.equal(bar().visible, true)
    assert.equal(bar().text, '缓存 60% · TPS 50')
    assert.equal(reads, beforeReturn)
  } finally { dispose() }
})

test('a late read cannot reclaim the status bar after another selection', async () => {
  const h = harness(), latch = Promise.withResolvers(), entered = Promise.withResolvers()
  h.state.agents = ['A', 'B'].map(id => ({ agent: 'opencode2', sessionId: id, title: id }))
  const dispose = startMetrics(h.orca, { locate: async () => 'mock', clientFactory: () => async (_, path) => {
    const id = path.split('/')[3]
    if (!path.endsWith('/message')) return { data: { id, title: '会话' + id, location: { directory: '/project' } } }
    if (id === 'A') { entered.resolve(); await latch.promise }
    return page
  } })
  const select = id => request(h, 'sample', { choice: { agentId: id, workspaceId: 'w' } })
  try {
    const late = select('A')
    await entered.promise
    await select('B')
    assert.match(h.statuses.at(-1).tooltip, /会话B/)
    latch.resolve()
    assert.deepEqual(await late, { cancelled: true })
    assert.match(h.statuses.at(-1).tooltip, /会话B/)
  } finally { latch.resolve(); dispose() }
})

test('same-workspace notifications and rejected choices keep the last confirmed chat, including when names match', async () => {
  const h = harness()
  h.state.agents = ['A', 'B'].map(id => ({ agent: 'opencode2', sessionId: id, title: '同名' }))
  const dispose = startMetrics(h.orca, { locate: async () => 'mock', clientFactory: () => async (_, path) => {
    const id = path.split('/')[3]
    if (!path.endsWith('/message')) return { data: { id, title: '同名', location: { directory: '/project' } } }
    const hit = id === 'A' ? 60 : 20
    return { data: [{ id: 'm', type: 'assistant', model: { providerID: 'p', id: 'model' }, finish: 'stop',
      time: { created: 100, firstToken: 110, streamed: 1110, completed: 1110 },
      tokens: { input: 100 - hit, output: id === 'A' ? 50 : 25, reasoning: 0, cache: { read: hit, write: 0 } }
    }], cursor: { next: null } }
  } })
  const select = (agentId, sessionId) => request(h, 'sample', { choice: { workspaceId: 'w', agentId, sessionId } })
  try {
    for (const [id, other, text] of [['A', 'B', '缓存 60% · TPS 50'], ['B', 'A', '缓存 20% · TPS 25']]) {
      assert.equal((await select(id, id)).barBound, true)
      const count = h.statuses.length
      h.events.get('workspace.changed')({ context: h.state.context })
      h.events.get('agent.status.changed')({ workspaceListId: 'w', sessionId: other })
      assert.ok((await select('removed', 'removed')).error)
      assert.ok((await select(other, 'outdated-id')).error)
      assert.ok((await request(h, 'sample', { localOnly: true, choice: { workspaceId: 'w' },
        archive: { workspaceId: 'w', harness: 'opencode2', id: 'removed' } })).error)
      assert.equal((await request(h, 'filter')).session.id, id)
      assert.equal(h.statuses.length, count)
      assert.equal(h.statuses.at(-1).text, text)
      h.events.get('agent.status.changed')({ workspaceListId: 'w', sessionId: id })
      assert.equal(h.posts.at(-1).name, 'invalidated')
    }
  } finally { dispose() }
})

test('slow status writes, stale snapshots and unrelated sources cannot override a new binding', async () => {
  const { createMetricsBar } = await import('../plugins/opencode-metrics/src/status-bar.mjs')
  const block = Promise.withResolvers(), started = Promise.withResolvers(), painted = []
  const bar = createMetricsBar({ call: async (_, patch) => {
    if (patch.text.includes('TPS 50')) { started.resolve(); await block.promise }
    painted.push(patch)
  } })
  const scope = { workspaceId: 'w', directory: '/project', harness: 'opencode2', runtime: '' }
  const saved = { at: 10, complete: true, summary: { hit: .6, speed: { tps: 50 } } }
  bar.bind(scope, 'a', 'A')
  const delayed = bar.update(scope, 'a', saved, 1)
  await started.promise
  bar.bind(scope, 'b', 'B')
  const live = { ...saved, estimate: 12.5, summary: { hit: 0 } }
  const next = bar.update(scope, 'b', live, 4)
  bar.update(scope, 'a', saved, 8)
  bar.update({ ...scope, harness: 'opencode' }, 'b', saved, 8)
  bar.update(scope, 'b', saved)
  bar.update(scope, 'b', { ...saved, at: 11 }, 2)
  block.resolve()
  await Promise.all([delayed, next])
  assert.equal(painted.at(-1).text, '缓存 0% · TPS ≈ 12.5')
  assert.match(painted.at(-1).tooltip, /B.*估算/)
  await bar.clear()
  assert.equal(painted.at(-1).text, '缓存 — · TPS —')
  assert.equal(painted.at(-1).visible, false)
  const afterClear = painted.length
  await bar.update(scope, 'b', { ...saved, at: 12 }, 8)
  await bar.clear()
  assert.equal(painted.length, afterClear)
})

test('leaving the selected conversation while its status write is in flight hides the item after that write', async () => {
  const { createMetricsBar } = await import('../plugins/opencode-metrics/src/status-bar.mjs')
  const started = Promise.withResolvers(), release = Promise.withResolvers(), visible = []
  const bar = createMetricsBar({ call: async (_, patch) => {
    if (patch.text.includes('TPS 50')) { started.resolve(); await release.promise }
    visible.push(patch.visible)
  } })
  const scope = { workspaceId: 'w', directory: '/project', harness: 'opencode2', runtime: '' }
  const data = { at: 10, summary: { hit: .6, speed: { tps: 50 } } }
  await bar.bind(scope, 'A', '同名')
  const pending = bar.update(scope, 'A', data)
  await started.promise
  const hidden = bar.clear()
  assert.equal(bar.matches(scope, 'A'), false)
  await bar.update(scope, 'A', { ...data, at: 11 })
  release.resolve()
  await Promise.all([pending, hidden])
  assert.deepEqual(visible, [true, true, false])
})

const tick = () => new Promise(resolve => setImmediate(resolve))
function focusOn(h, activeAgent) {
  h.state.context = { workspaceId: 'w', activeAgent }
  h.events.get('workspace.changed')?.({ context: h.state.context })
}
const chat = id => ({ surface: 'chat', agent: 'opencode2', orcaSessionId: 'orca-' + (id || 'new'),
  providerSessionId: id, terminalId: null })
function usageClient(values, beforePage = () => {}) {
  return () => async (_, path) => {
    const id = path.split('/')[3]
    if (!path.endsWith('/message')) return { data: { id, title: '同名', location: { directory: '/project' } } }
    await beforePage(id)
    const rate = values.get(id)
    assert.ok(Number.isFinite(rate), 'unexpected session ' + id)
    return { data: [{ id: 'm', type: 'assistant', model: { providerID: 'p', id: 'm' }, finish: 'stop',
      time: { created: 0, firstToken: 10, streamed: 1010, completed: 1010 },
      tokens: { input: 10, output: rate, reasoning: 0, cache: { read: rate, write: 90 - rate } }
    }], cursor: { next: null } }
  }
}
test('public chat and terminal focus, file retention, pending first turn, close and foreign harness', async () => {
  const h = harness(), reads = []
  h.state.agents = ['a','b'].map(sessionId => ({ agent: 'opencode2', title: '同名', sessionId }))
  focusOn(h, chat('a'))
  const dispose = startMetrics(h.orca, { locate: async () => 'mock',
    clientFactory: usageClient(new Map([['a',60],['b',20]]), id => reads.push(id)) })
  const bar = () => h.statuses.at(-1)
  try {
    await tick()
    assert.equal(bar().text, '缓存 60% · TPS 60')
    focusOn(h, null); await tick()
    assert.equal(bar().text, '缓存 60% · TPS 60')
    focusOn(h, { surface: 'terminal', terminalId: 'term-b', orcaSessionId: null, agent: 'opencode2', providerSessionId: 'b' })
    await tick()
    assert.equal(bar().text, '缓存 20% · TPS 20')
    focusOn(h, null); await tick()
    assert.equal(bar().text, '缓存 20% · TPS 20')
    focusOn(h, chat(null)); await tick()
    assert.equal(bar().text, '缓存 待首轮 · TPS —')
    assert.ok((await request(h, 'sample')).pendingSession)
    focusOn(h, chat('a')); await tick()
    assert.equal(bar().text, '缓存 60% · TPS 60')
    h.state.agents = h.state.agents.slice(1)
    focusOn(h, null); await tick()
    assert.equal(bar().text, '缓存 — · TPS —')
    focusOn(h, chat('b')); await tick()
    for (const agent of ['claude','pi']) {
      focusOn(h, { ...chat('not-opencode'), agent }); await tick()
      assert.equal(bar().visible, false)
      focusOn(h, null); await tick()
      assert.equal(bar().text, '缓存 — · TPS —')
      assert.ok((await request(h, 'sample')).error)
    }
    assert.deepEqual(reads, ['a','b'])
  } finally { dispose() }
})
test('a cold or warm bar click opens the declared panel and requests one live reading of the pinned chat', async () => {
  const h = harness(), opens = [], reads = []
  const values = new Map([['a',60],['b',20]])
  h.state.agents = [...values.keys()].map(sessionId => ({ agent: 'opencode2', sessionId }))
  focusOn(h, chat('a'))
  const options = { locate: async () => 'mock', clientFactory: usageClient(values, id => reads.push(id)),
    openPanel: async (...args) => { opens.push(args); return true } }
  let dispose = startMetrics(h.orca, options)
  try {
    await tick()
    await request(h, 'sample', { localOnly: true, choice: { workspaceId: 'w', agentId: 'b' } })
    dispose(); dispose = startMetrics(h.orca, options)
    await tick()
    assert.equal(h.statuses.at(-1).text, '缓存 20% · TPS 20')
    for (const next of [32,45]) {
      values.set('b', next)
      const before = reads.length
      await h.commands.get('metrics.open')()
      const intent = await request(h, 'take-open')
      assert.equal(intent.refresh, true)
      assert.deepEqual(await request(h, 'take-open'), intent)
      const result = await request(h, 'sample', { fromBar: true, ...intent })
      assert.equal((await request(h, 'take-open')).refresh, false)
      assert.deepEqual(await request(h, 'sample', { fromBar: true, ...intent }), { claimed: true })
      assert.equal(result.session.id, 'b')
      assert.equal(result.scope.mode, 'manual')
      assert.equal(result.summary.lastHit, next / 100)
      assert.equal(h.statuses.at(-1).text, '缓存 ' + next + '% · TPS ' + next)
      assert.deepEqual(reads.slice(before), ['b'])
    }
    assert.deepEqual(opens, Array(2).fill(['local.opencode-metrics','metrics']))
    await request(h, 'auto', { workspaceId:'w' }); await tick()
    assert.equal(h.statuses.at(-1).text, '缓存 60% · TPS 60')
  } finally { dispose() }
})
test('old checkpoints paint immediately, then revalidate once and do not rewrite identical measurements', async () => {
  const h = harness(), values = new Map([['s',30]]), block = Promise.withResolvers()
  let held = false, writes = 0
  h.orca.storage.set = async (key, val) => { writes++; h.saved.set(key, val) }
  focusOn(h, chat('s'))
  const options = { locate: async () => 'mock', clientFactory: usageClient(values, () => held && block.promise) }
  let dispose = startMetrics(h.orca, options)
  try {
    await tick(); dispose(); values.set('s',55); held = true
    dispose = startMetrics(h.orca, options); await tick()
    assert.equal(h.statuses.at(-1).text, '缓存 30% · TPS 30')
    block.resolve(); await tick()
    assert.equal(h.statuses.at(-1).text, '缓存 55% · TPS 55')
    const count = writes; dispose()
    dispose = startMetrics(h.orca, options); await tick()
    assert.equal(writes, count)
  } finally { block.resolve(); dispose() }
})

test('a slow automatic result cannot reclaim the bar after B and the active background slot shares the read', async () => {
  const h = harness(), reads = []
  const waiting = Promise.withResolvers(), backgroundJoined = Promise.withResolvers()
  h.orca.storage.set = async (k,v) => {
    h.saved.set(k,v)
    if (k.startsWith('opencode.usage.') && JSON.parse(v).some(row => row.id === 'a' && row.pending)) backgroundJoined.resolve()
  }
  h.state.agents = [{agent:'opencode2',sessionId:'a',state:'working'},{agent:'opencode2',sessionId:'b'}]
  focusOn(h, chat('a'))
  const dispose = startMetrics(h.orca, { locate: async () => 'mock',
    clientFactory:usageClient(new Map([['a',60],['b',20]]), id => {
      reads.push(id)
      if (id === 'a') return waiting.promise
    }) })
  try {
    await backgroundJoined.promise
    await tick()
    focusOn(h, chat('b')); await tick()
    assert.equal(h.statuses.at(-1).text, '缓存 20% · TPS 20')
    waiting.resolve(); await tick()
    assert.equal(h.statuses.at(-1).text, '缓存 20% · TPS 20')
    assert.deepEqual(reads,['a','b'])
  } finally { waiting.resolve(); dispose() }
})

test('an older host withdraws inferred metrics when a second chat makes focus ambiguous', async () => {
  const h = harness(), reads = []
  h.state.agents = ['a','b'].map(sessionId => ({agent:'opencode2', sessionId, state:'done'}))
  h.state.agents.push({agent:'codex',sessionId:'c'})
  const dispose = startMetrics(h.orca, { locate: async () => 'mock',
    clientFactory:usageClient(new Map([['a',60],['b',20]]), id => reads.push(id)) })
  try {
    await tick()
    assert.equal(h.statuses.at(-1).text, '缓存 — · TPS —')
    assert.ok(h.statuses.at(-1).visible)
    h.state.agents.pop()
    h.state.agents[1].state = 'working'
    h.events.get('agent.status.changed')({workspaceListId:'w', sessionId:'b',state:'working'})
    await tick()
    assert.match(h.statuses.at(-1).tooltip,/推定/)
    assert.equal(h.statuses.at(-1).text,'缓存 20% · TPS 20')
    h.state.agents[0].state = 'working'
    h.events.get('workspace.changed')({context:h.state.context})
    await tick()
    assert.equal(h.statuses.at(-1).text,'缓存 — · TPS —')
    h.state.agents = [{agent:'opencode2',sessionId:'a',state:'done'}]
    h.events.get('agent.status.changed')({workspaceListId:'w',sessionId:'a',state:'done'})
    await tick()
    assert.equal(h.statuses.at(-1).text,'缓存 60% · TPS 60')
    h.state.agents.push({agent:'opencode2',sessionId:'b',state:'done'})
    const before = reads.length
    h.events.get('agent.status.changed')({workspaceId:'w',workspaceListId:'identity:other-format',sessionId:'b',state:'done'})
    await tick()
    assert.equal(h.statuses.at(-1).text,'缓存 — · TPS —')
    assert.ok(h.statuses.at(-1).visible)
    assert.equal(reads.length,before)
  } finally { dispose() }
})

test('focused harness, workspace and provider ID isolate equal-ID exports and late updates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cross-harness-'))
  const h = harness(), id = '12345678-1234-4123-8123-123456789abc'
  h.orca.settings.get = async () => ({ metricsDirectory: root })
  const rows = ['codex','antigravity','opencode2'].map(agent => ({ agent, sessionId: id, title: '同名', state: 'done' }))
  h.state.agents = rows
  const codex = n => captureCodexSnapshot(root, { threadId: id, observedAtUnixNano: String(BigInt(n)*1000000000n),
    totalInput: 100, cacheRead: 48, tps: n })
  const agy = (state, value, at) => captureAgyStatusLine(root, { product: 'antigravity', cwd: '/project',
    conversation_id: id, model: { id: 'fixture' }, agent_state: state,
    context_window: { total_output_tokens: value, current_usage: { input_tokens: 100, cache_read_input_tokens: 0 } } }, at)
  codex(22)
  agy('working', 0, 1000); agy('idle', 44, 2000)
  const select = async agent => { focusOn(h, { ...chat(id), agent }); await tick() }
  const text = () => h.statuses.at(-1).text
  const reads = []
  const dispose = startMetrics(h.orca, { locate: async () => 'mock', clientFactory: usageClient(new Map([[id,37]]), i=>reads.push(i)) })
  try {
    await select('opencode2'); assert.equal(text(), '缓存 37% · TPS 37')
    await select('codex'); assert.equal(text(), 'Codex · 缓存 48% · TPS ≈ 22')
    await select('antigravity'); assert.equal(text(), 'AGY · 缓存 0% · TPS ≈ 44')
    codex(55)
    focusOn(h, null); await tick(); assert.equal(text(), 'AGY · 缓存 0% · TPS ≈ 44')
    const sample = await request(h, 'sample')
    assert.equal(sample.external, 'AGY')
    assert.notEqual(sample.scope.candidates[0].id, sample.scope.candidates[1].id)
    await select('codex'); assert.equal(text(), 'Codex · 缓存 48% · TPS ≈ 55')
    await select('antigravity')
    h.state.workspaces[0].path = '/different'
    await select('antigravity'); assert.equal(text(), 'AGY · 缓存 — · TPS —')
    assert.deepEqual(reads,[id])
  } finally { dispose() }
})

test('first status click forces a source read and second opens, resetting on a conversation change', async () => {
  const h = harness(), opens = [], reads = []
  const values = new Map([['a', 30], ['b', 55]])
  h.state.agents = [...values.keys()].map(sessionId => ({ agent: 'opencode2', sessionId }))
  focusOn(h, chat('a'))
  const dispose = startMetrics(h.orca, { locate: async () => 'mock',
    clientFactory: usageClient(values, id => reads.push(id)), openPanel: async () => { opens.push(true); return true } })
  const click = h.commands.get('metrics.click')
  try {
    await tick()
    values.set('a', 45)
    const before = reads.length
    await click()
    assert.equal(h.statuses.at(-1).text, '已刷新 · 缓存 45% · TPS 45')
    assert.deepEqual(reads.slice(before), ['a'])
    assert.equal((await request(h, 'take-open')).refresh, false)
    focusOn(h, chat('b')); await tick()
    values.set('b', 61)
    await click()
    assert.equal(opens.length, 0)
    assert.equal(h.statuses.at(-1).text, '已刷新 · 缓存 61% · TPS 61')
    await click()
    assert.equal(opens.length, 1)
    assert.equal((await request(h, 'take-open')).refresh, true)
    await Promise.all([click(), click()])
    assert.equal(opens.length, 2)
  } finally { dispose() }
})

test('bar confirms an actual change, reports identical samples, expires and retains a failed read', async () => {
  const h = harness(), opens = [], values = new Map([['s', 35]])
  let now = 0, offline = false
  const dispose = startMetrics(h.orca, { now: () => now, locate: async () => 'mock',
    clientFactory: usageClient(values, () => { if (offline) throw Error('offline') }),
    openPanel: async () => { opens.push(now); return true } })
  const click = h.commands.get('metrics.click')
  const bar = () => h.statuses.at(-1)
  try {
    await tick()
    assert.equal((await request(h,'sample',{localOnly:true})).scope.origin,'inferred')
    assert.equal(await click(), '暂无新读数')
    assert.match(bar().tooltip, /推定.*OpenCode.*最近 35%.*累计 35%.*采样于/)
    now += 3001
    values.set('s',50)
    assert.equal(await click(), '已刷新当前会话的指标')
    assert.equal(opens.length, 0)
    now += 3000
    await click()
    assert.deepEqual(opens,[6001])
    offline = true
    await click()
    assert.match(bar().text,/读取失败.*50%/)
    assert.match(bar().tooltip,/保留上次读数.*采样于/)
    offline = false
    now += 4000
    assert.equal(await click(), '暂无新读数')
    assert.doesNotMatch(bar().tooltip,/读取失败/)
  } finally { dispose() }
})

test('status ahead of the roster follows only a known, unambiguous newer session', async () => {
  const h = harness()
  const a = { agent: 'opencode2', sessionId: 'a', state: 'done', stateStartedAt: 200 }
  const b = { agent: 'opencode2', sessionId: 'b', state: 'done', stateStartedAt: 100 }
  h.state.agents = [a,b]
  const dispose = startMetrics(h.orca, { locate: async () => 'mock',
    clientFactory: usageClient(new Map([['a',25],['b',70]])) })
  const notify = async (id, at, state, receivedAt = at) => {
    h.events.get('agent.status.changed')({ workspaceListId: 'w', workspaceId: 'alias',
      sessionId: id, receivedAt, mainAgent: { state, stateStartedAt: at } })
    await tick()
  }
  const selected = async () => (await request(h, 'sample')).session?.id
  try {
    await tick()
    assert.equal(await selected(), 'a')
    await notify('unknown', 210, 'working')
    assert.equal(await selected(), 'a')
    await notify('b', 220, 'working')
    assert.equal(await selected(), 'b')
    assert.match(h.statuses.at(-1).text, /70%/)
    assert.equal(b.state, 'done')
    await notify('b', 110, 'done', 230)
    assert.equal(await selected(), 'b')
    await notify('a', 240, 'working')
    assert.equal(h.statuses.at(-1).text, '缓存 — · TPS —')
    await notify('a', 250, 'done')
    assert.equal(await selected(), 'b')
    b.stateStartedAt = 270
    await notify('a', 280, 'done')
    assert.equal(await selected(), 'a')
    await request(h, 'sample', { choice: { workspaceId: 'w', agentId: 'a' } })
    await notify('b', 290, 'working')
    assert.equal(await selected(), 'a')
  } finally { dispose() }
})

test('a failed roster refresh never claims a new reading or re-reads the previous target', async () => {
  const h = harness()
  const reads = []
  const dispose = startMetrics(h.orca, { locate: async () => 'mock',
    clientFactory: usageClient(new Map([['s',35]]), () => reads.push(1)) })
  try {
    await tick()
    const count = reads.length
    const call = h.orca.host.call
    h.orca.host.call = async (name, ...args) => {
      if (name === 'agents.list') throw Error('offline')
      return call(name,...args)
    }
    assert.match(await h.commands.get('metrics.click')(), /未能核实/)
    assert.match(h.statuses.at(-1).text, /保留旧值.*35%/)
    assert.equal(reads.length, count)
    h.orca.host.call = call
    assert.equal((await request(h,'sample')).scope.stale, false)
  } finally { dispose() }
})

test('old host resolves the latest completed chat and keeps the second click armed across completion', async () => {
  const h = harness(), opens = []
  const a = { agent: 'opencode2', sessionId: 'a', state: 'done', stateStartedAt: 100 }
  const b = { agent: 'opencode2', sessionId: 'b', state: 'done', stateStartedAt: 200 }
  h.state.agents = [a, b, { agent: 'other', state: 'done' }]
  const dispose = startMetrics(h.orca, { locate: async () => 'mock',
    clientFactory: usageClient(new Map([['a', 25], ['b', 70]])),
    openPanel: async () => { opens.push(true); return true } })
  const notify = row => h.events.get('agent.status.changed')({ workspaceId: 'w', ...row })
  try {
    await tick()
    assert.equal((await request(h, 'sample')).session.id, 'b')
    assert.equal((await request(h, 'sample')).scope.recent, 'done')
    b.state = 'waiting'; notify(b); await tick()
    assert.equal((await request(h, 'sample')).scope.recent, 'waiting')
    assert.equal((await request(h, 'sample')).session.id, 'b')
    a.state = 'working'; notify(a); await tick()
    await h.commands.get('metrics.click')()
    a.state = 'done'; a.stateStartedAt = 300; notify(a); await tick()
    await h.commands.get('metrics.click')()
    assert.equal(opens.length, 1)
    assert.equal((await request(h, 'sample')).session.id, 'a')
    b.stateStartedAt = 300; notify(b); await tick()
    assert.equal(h.statuses.at(-1).text, '缓存 — · TPS —')
  } finally { dispose() }
})

test('OpenCode panel restores old checkpoints without a CLI read, isolates sessions and replaces undo history', async () => {
  const saved = new Map()
  let reads = 0
  const turns = [30,90].flatMap((read,i) => [
    {id:'u'+i,type:'user',time:{created:i*2000}},
    {id:'a'+i,type:'assistant',finish:'stop',time:{created:i*2000+10,firstToken:i*2000+20,streamed:i*2000+520,completed:i*2000+1010},
      tokens:{input:100-read,cache:{read,write:0},output:15,reasoning:5}},
    {id:'i'+i,type:'idle',time:{created:i*2000+1100}}
  ])
  let current = turns
  function open() {
    const h = harness(saved)
    h.state.context.activeAgent = null
    const sample = (localOnly = false) => request(h,'sample',{localOnly, pin:false,
      choice:{workspaceId:'w',agentId:h.state.agents[0].sessionId}})
    const dispose = startMetrics(h.orca,{locate:async()=>'test',clientFactory:()=>async(_,path)=>{
      reads++
      if (path.endsWith('/message')) return {data:[...current].reverse(),cursor:{next:null}}
      return info
    }})
    return {h,dispose,sample}
  }
  const one = open()
  const expected = [[3010,.9,.6,20,40,.9],[1010,.3,.3,20,40,.3]]
  try { assert.deepEqual((await one.sample()).summary.history,expected) }
  finally { one.dispose() }
  const key = [...saved.keys()].find(k=>k.startsWith('opencode.usage.v1.'))
  const records = JSON.parse(saved.get(key))
  delete records[0].summary.history
  saved.set(key,JSON.stringify(records))
  const two = open()
  const count = reads
  try {
    const local = await two.sample(true)
    assert.equal(local.persisted,true)
    assert.deepEqual(local.summary.history,expected)
    assert.equal(reads,count)
    current = [...turns,{id:'u3',type:'user',time:{created:4500}}]
    assert.deepEqual((await two.sample()).summary.history,expected)
    current = turns.slice(0,3)
    assert.deepEqual((await two.sample()).summary.history,expected.slice(1))
    two.h.state.agents = [{agent:'opencode2',sessionId:'other',title:'OpenCode'}]
    two.h.events.get('workspace.changed')({})
    assert.equal((await two.sample(true)).summary,undefined)
  } finally { two.dispose() }
})
