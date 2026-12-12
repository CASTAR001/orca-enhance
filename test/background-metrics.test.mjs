import test from 'node:test'
import assert from 'node:assert/strict'
import { startBackground } from '../plugins/opencode-metrics/src/background.mjs'
import { createCheckpoints } from '../plugins/opencode-metrics/src/checkpoints.mjs'

function fixture(checkpoints) {
  let now = 0,
    seq = 0
  const timers = new Map(),
    reads = [],
    states = new Map()
  const workspaces = ['one', 'two', 'remote'].map((id) => ({
    id,
    path: '/' + id,
    hostId: id === 'remote' ? 'ssh' : 'local'
  }))
  const host = {
    async call(name, args) {
      if (name === 'workspace.list') return { workspaces }
      const { workspaceId } = args
      assert.notEqual(workspaceId, 'remote')
      return { agents: [...states.values()].filter((agent) => agent.workspace === workspaceId) }
    }
  }
  let hold
  const monitor = startBackground(
    { host, settings: { get: async () => ({}) } },
    {
      checkpoints,
      time: () => now,
      locate: async () => 'mock',
      later(f, ms) {
        timers.set(++seq, { f, at: now + ms })
        return seq
      },
      cancel: (id) => timers.delete(id),
      clientFactory: (_, dir) => async (_, route) => {
        const [, , , id, part] = route.split('/')
        const row = states.get(id)
        assert.equal('/' + row.workspace, dir)
        if (!part) return { data: { id, location: { directory: dir }, title: id } }
        reads.push({ at: now, id })
        if (hold) {
          const fn = hold
          hold = null
          await fn()
        }
        const running = row.state === 'working'
        return {
          cursor: { next: null },
          data: [
            {
              id: 'm-' + id,
              type: 'assistant',
              time: { created: 5, firstToken: 10, ...(!running && { streamed: 1010, completed: 1010 }) },
              status: running ? 'running' : 'completed',
              finish: running ? undefined : 'stop',
              tokens: {
                input: 2,
                output: Number(id.slice(1)),
                reasoning: 0,
                cache: { read: 8, write: 0 }
              }
            },
            { id: 'idle', type: 'idle', time: { created: 1 } }
          ]
        }
      }
    }
  )
  async function advance(ms) {
    const until = now + ms
    while (timers.size) {
      const [id, next] = [...timers].sort((a, b) => a[1].at - b[1].at)[0]
      if (next.at > until) break
      now = next.at
      timers.delete(id)
      await next.f()
    }
    now = until
  }
  function add(id, workspace, agent = 'opencode2', state = 'working') {
    states.set(id, { sessionId: id, agent, state, workspace })
  }
  return {
    monitor,
    reads,
    states,
    add,
    advance,
    timers,
    hold(fn) {
      hold = fn
    },
    snapshot(id, ws) {
      return monitor.snapshot({ workspaceId: ws, directory: '/' + ws, harness: 'opencode2' }, id)
    },
    end(id) {
      const s = states.get(id)
      s.state = 'done'
      monitor.changed({ workspaceListId: s.workspace, sessionId: id, state: 'done' })
    }
  }
}

test('five named sessions across local workspaces are sampled independently, staggered and stopped after final readings', async () => {
  const store = new Map()
  const storage = { get: async key => store.get(key), set: async (key, value) => store.set(key, value) }
  const h = fixture(createCheckpoints(storage))
  for (let n = 1; n <= 5; n++) h.add('s' + n, n % 2 ? 'one' : 'two')
  h.add('s6', 'remote')
  h.add('s7', 'one', 'codex')
  h.add('s8', 'one', 'agy')
  h.add('s9', 'two', 'opencode2', 'done')
  try {
    await h.advance(1050)
    assert.equal(h.reads.length, 5)
    assert.equal(new Set(h.reads.map((r) => r.at)).size, 5)
    assert.equal(h.snapshot('s3', 'one').session.id, 's3')
    assert.equal(h.snapshot('s3', 'two'), null)
    await h.advance(7500)
    assert.equal(h.reads.length, 5)
    h.end('s3')
    await h.advance(600)
    assert.equal(h.reads.at(-1).id, 's3')
    assert.equal(h.snapshot('s3', 'one').summary.speed.tps, 3)
    await h.advance(2200)
    assert.equal(h.reads.filter((r) => r.id === 's3').length, 2)
    for (const id of ['s1', 's2', 's4', 's5']) h.end(id)
    await h.advance(2000)
    const count = h.reads.length
    assert.equal(h.timers.size, 0)
    await h.advance(120000)
    assert.equal(h.reads.length, count)
    for (const r of h.reads) assert.ok(['s1', 's2', 's3', 's4', 's5'].includes(r.id))
    assert.equal(h.snapshot('s4', 'two').summary.speed.tps, 4)
    const restarted = createCheckpoints(storage)
    for (let n = 1; n <= 5; n++) {
      const workspaceId = n % 2 ? 'one' : 'two'
      const record = await restarted.lookup({ workspaceId, directory: '/' + workspaceId, harness: 'opencode2' }, 's' + n)
      assert.equal(record.summary.speed.tps, n)
      assert.equal(record.summary.hit, .8)
      assert.ok(!record.pending)
    }
  } finally {
    h.monitor.dispose()
  }
})

test('a completion arriving during an active read cannot publish stale streaming data', async () => {
  const h = fixture()
  h.add('s1', 'one')
  try {
    h.hold(async () => h.end('s1'))
    await h.advance(0)
    assert.equal(h.snapshot('s1', 'one'), null)
    await h.advance(2000)
    assert.equal(h.snapshot('s1', 'one').running, false)
    assert.equal(h.reads.length, 2)
  } finally {
    h.monitor.dispose()
  }
})

test('a lagging roster, a working child and a delayed event cannot restart a finished main session', async () => {
  const h = fixture()
  h.add('s1', 'one')
  try {
    await h.advance(200)
    const event = { workspaceId: 'one', workspaceListId: 'identity:one', sessionId: 's1', state: 'working' }
    h.monitor.changed({ ...event, mainAgent: { state: 'done' }, receivedAt: 200 })
    h.monitor.changed({ ...event, receivedAt: 100 })
    await h.advance(3000)
    assert.equal(h.timers.size, 0)
    assert.equal(h.reads.length, 3)
    assert.equal(h.snapshot('s1', 'one'), null)
    h.monitor.changed({ ...event, receivedAt: 3500 })
    await h.advance(500)
    assert.equal(h.snapshot('s1', 'one').running, true)
  } finally {
    h.monitor.dispose()
  }
})

test('focus reserves a slot among six active sessions and accelerates only that session', async () => {
  const h = fixture()
  for (let i = 1; i <= 6; i++) h.add('s' + i, 'one')
  try {
    await h.advance(1000)
    assert.equal(h.reads.some(r => r.id === 's6'), false)
    h.monitor.focus({ workspaceId: 'one', directory: '/one', harness: 'opencode2' }, 's6')
    await h.advance(6500)
    const reads = h.reads.filter(r => r.id === 's6')
    assert.equal(reads.length, 3)
    assert.equal(reads[1].at - reads[0].at, 2500)
    assert.equal(h.reads.filter(r => r.id === 's2').length, 1)
    for (let i = 1; i <= 6; i++) h.end('s' + i)
    await h.advance(5000)
    const count = h.reads.length
    await h.advance(120000)
    assert.equal(h.reads.length, count)
    assert.equal(h.timers.size, 0)
  } finally { h.monitor.dispose() }
})
