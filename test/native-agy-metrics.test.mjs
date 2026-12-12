import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createNativeAgy } from '../plugins/opencode-metrics/src/native-agy.mjs'

const provider = '10000000-0000-4000-8000-000000000001'
const chat = '20000000-0000-4000-8000-000000000001'
const empty = { at: 0, external: 'AGY', summary: { speed: null, hit: null } }
function fixture() {
  const scope = { workspaceId: 'w', harness: 'antigravity', directory: '/project',
    candidates: [{ harness: 'antigravity', sessionId: provider, terminalId: null }] }
  const row = { worktreeId: 'w', kind: 'chat', agent: 'antigravity', paneKey: 'p', orcaSessionId: chat }
  const entry = { kind: 'message', role: 'assistant', text: 'abcd'.repeat(120) }
  const page = { kind: 'chat', source: 'chat', agent: 'antigravity', orcaSessionId: chat, state: 'done', entries: [entry] }
  const state = { agent: 'antigravity', sessionId: provider, state: 'done', stateStartedAt: 3000 }
  const saved = new Map(), calls = []
  const api = { storage: { get: k => saved.get(k), set: (k, v) => saved.set(k, v) },
    host: { call: async () => ({ agents: [state] }) } }
  let beforeRead = async () => {}
  const cli = async args => {
    calls.push(args)
    if (args[0] === 'list') return { agents: [row] }
    await beforeRead()
    return page
  }
  const create = () => createNativeAgy(api, () => {}, cli)
  const native = create()
  native.observe(scope)
  function status(state, time, outcome) {
    native.status({ workspaceId: 'w', paneKey: 'p', sessionId: provider, mainAgent: { state, stateStartedAt: time, outcome } })
  }
  return { native, create, scope, status, row, entry, page, state, calls, saved,
    block(fn) { beforeRead = fn }, read: force => native.reading(scope, provider, empty, force) }
}

test('native AGY derives only the completed visible answer speed and a click rechecks the exact chat', async () => {
  const h = fixture()
  try {
    h.status('working', 1000); h.status('done', 3000, 'success')
    const value = await h.read()
    assert.equal(value.summary.speed.tps, 60)
    assert.equal(value.summary.hit, null)
    assert.deepEqual(h.calls, [['list', '--worktree', 'id:w', '--state', 'done'], ['read', 'orca_session_id:'+chat, '--limit', '1']])
    await h.read(true)
    assert.deepEqual(h.calls.slice(2), h.calls.slice(0, 2))
    assert.deepEqual([...h.saved.values()].map(JSON.parse), [{ at: 3000, tps: 60 }, { id: provider, at: 3000 }])
    const cold = h.create()
    try {
      const row = { agent: 'antigravity', sessionId: null, terminalId: null, state: 'done', stateStartedAt: 3000 }
      const replay = paneKey => cold.status({ workspaceId: 'w', paneKey, mainAgent: { state: 'done', outcome: 'success', stateStartedAt: 3000 } })
      replay('p')
      assert.equal((await cold.restoreRoster('w', [row]))[0].sessionId, provider)
      assert.equal((await cold.restoreRoster('other', [row]))[0].sessionId, null)
      assert.equal((await cold.restoreRoster('w', [row, { ...row }]))[0].sessionId, null)
      replay('different')
      assert.equal((await cold.restoreRoster('w', [row]))[0].sessionId, null)
      cold.observe(h.scope)
      assert.equal((await cold.reading(h.scope, provider, empty, true)).summary.speed.tps, 60)
      assert.equal(h.calls.length, 4)
    } finally { cold.dispose() }
  } finally { h.native.dispose() }
})

test('native AGY discards ambiguous, shortened, interrupted, late and mismatched replies', async () => {
  for (const setup of [
    h => { h.entry.shortened = true }, h => { h.page.orcaSessionId = provider },
    h => { h.row.agent = 'codex' }, h => { h.row.hostId = 'remote' },
    h => { h.page.state = 'working' }, h => { h.state.stateStartedAt = 9000 },
    h => { h.block(() => h.status('working', 5000)) },
    h => { h.scope.candidates.push({harness:'antigravity',sessionId:provider,terminalId:'other'}) }
  ]) {
    const h = fixture()
    try {
      setup(h); h.status('working',1000); h.status('done',3000,'success')
      assert.equal((await h.read()).summary.speed, null)
      assert.equal(h.saved.size,0)
    } finally { h.native.dispose() }
  }
  const h = fixture()
  try {
    h.status('done', 3000, 'success'); await h.read(true)
    h.status('working', 4000); h.status('done', 5000, 'interruption'); await h.read(true)
    assert.equal(h.calls.length, 0)
  } finally { h.native.dispose() }
})

test('chat slots follow host status across rebinds without selecting an ambiguous provider', () => {
  const h = fixture()
  const other = '20000000-0000-4000-8000-000000000002'
  const pane = id => 'structured-agent-session-' + id + ':' + id
  const event = (id, session, at) => h.native.status({
    workspaceId: 'w', paneKey: pane(id), sessionId: session, mainAgent: { state: 'waiting', stateStartedAt: at }
  })
  try {
    event(chat, provider, 1)
    assert.equal(h.native.chatFor('w', provider), chat)
    assert.equal(h.native.chatFor('other-workspace', provider), undefined)
    event(other, provider, 2)
    assert.equal(h.native.chatFor('w', provider), undefined)
    event(chat, undefined, 3)
    assert.equal(h.native.chatFor('w', provider), other)
    event(chat, provider, 1)
    assert.equal(h.native.chatFor('w', provider), other)
  } finally { h.native.dispose() }
})
