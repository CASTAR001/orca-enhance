import { scopeFrom } from '../../../lib/opencode.mjs'
import { sessionKey, statusWorkspaceIds } from '../../../lib/metrics-core/identity.mjs'

import { createSource } from './source.mjs'

const PERIOD = 10_000
const MAX_ACTIVE = 5
// The status event often wins the race against OpenCode's durable message.
// Read immediately, then at ~1.5, 4 and 10s. Stop at the first final receipt.
const FINAL_DELAYS = [0, 1500, 2500, 6000]

// The host's lifecycle event carries no provider or path. Verify these on its roster
// before reading OpenCode. A single queue staggers all reads, even across workspaces.
export function startBackground(
  orca,
  { clientFactory, locate, checkpoints, onSample, onUnavailable, read = createSource({ clientFactory, locate, checkpoints }), time = Date.now, later = setTimeout, cancel = clearTimeout }
) {
  const entries = new Map()
  const pending = new Set()
  const lifetime = new AbortController()
  const events = new Map()
  const eventKey = (workspaceId, id) => JSON.stringify([workspaceId, id])
  // The status event cannot introduce an identity. Only update a unique row
  // already present on this workspace's roster, and only with a newer clock.
  function projectAgents(workspaceId, agents) {
    const counts = new Map()
    for (const a of agents) if (a.sessionId) counts.set(a.sessionId, (counts.get(a.sessionId) || 0) + 1)
    return agents.map(a => {
      if (!a.sessionId || counts.get(a.sessionId) !== 1) return a
      const event = events.get(eventKey(workspaceId, a.sessionId))
      if (!event?.started || time() - event.at >= 60_000 || !Number.isFinite(a.stateStartedAt) ||
          event.started <= a.stateStartedAt) return a
      return { ...a, state: event.state, stateStartedAt: event.started }
    })
  }
  let focused
  const cadence = entry => sessionKey(entry.scope, entry.id) === focused ? 2500 : PERIOD
  let all = true
  let busy = false
  let timer
  let wakeAt = Infinity
  let lastRoster = 0
  function schedule(at) {
    if (lifetime.signal.aborted || busy || at >= wakeAt) return
    cancel(timer)
    wakeAt = at
    timer = later(
      () => {
        wakeAt = Infinity
        return pump()
      },
      Math.max(0, at - time())
    )
  }
  function transition(entry, active, recheck = false) {
    if (entry.active === active && !recheck) return
    entry.active = active
    entry.finalReads = active ? 0 : FINAL_DELAYS.length
    entry.generation++
    entry.due = time()
    entry.snapshot = null
  }
  async function reconcile(refreshAll, ids) {
    const { signal } = lifetime
    const runtime = (await orca.settings.get()).cliPath || ''
    const { workspaces } = await orca.host.call('workspace.list', undefined, { signal })
    const local = new Map(
      workspaces
        .filter((ws) => ws.path && (!ws.hostId || ws.hostId === 'local'))
        .map((ws) => [ws.id, ws])
    )
    for (const [key, entry] of entries) {
      if (local.get(entry.scope.workspaceId)?.path !== entry.scope.directory) entries.delete(key)
    }
    const working = []
    for (const ws of local.values()) {
      if (!refreshAll && !ids.has(ws.id)) continue
      const { agents } = await orca.host.call('agents.list', { workspaceId: ws.id }, { signal })
      signal.throwIfAborted()
      const roster = projectAgents(ws.id, agents)
      const scope = scopeFrom({ workspaceId: ws.id }, [ws], roster)
      const candidates = new Map(scope.candidates.filter(a => a.sessionId).map(a => [
        sessionKey({ ...scope, runtime, harness: a.harness }, a.sessionId), a
      ]))
      // The roster can lag the event that woke us. Retain the main agent's latest
      // transition briefly, even when a child still keeps the combined state "working".
      for (const agent of candidates.values()) {
        const event = events.get(eventKey(ws.id, agent.sessionId))
        if (event && time() - event.at < 60_000) {
          const row = roster.find(a => a.sessionId === agent.sessionId && a.agent === agent.harness)
          if (!event.started || !Number.isFinite(row?.stateStartedAt) || event.started >= row.stateStartedAt)
            agent.state = event.state
        }
      }
      for (const [key, entry] of entries) {
        if (entry.scope.workspaceId !== ws.id) continue
        if (!candidates.has(key)) entries.delete(key)
        else if (candidates.get(key).state !== 'working') {
          const event = events.get(eventKey(ws.id, entry.id))
          // Very short turns may have no observed working roster between
          // two completions. Check a distinct terminal event exactly once.
          const recheck = event && !event.handled && !entry.finalReads && event.state !== 'working'
          if (event) event.handled = true
          transition(entry, false, recheck)
        }
      }
      for (const agent of candidates.values()) {
        const source = { workspaceId: ws.id, directory: scope.directory, harness: agent.harness, runtime }
        const key = sessionKey(source, agent.sessionId)
        if (agent.state === 'working') working.push({ scope: source, id: agent.sessionId })
        else if (!entries.has(key) && checkpoints) {
          const event = events.get(eventKey(ws.id, agent.sessionId))
          const interrupted = (await checkpoints.lookup(source, agent.sessionId))?.pending
          if (interrupted || event && !event.handled && event.state !== 'working') {
            if (event) event.handled = true
            entries.set(key, { scope: source, id: agent.sessionId,
              generation: 0, at: 0, active: false, finalReads: FINAL_DELAYS.length, due: time() })
          }
        }
      }
    }
    working.sort((a, b) => Number(sessionKey(b.scope, b.id) === focused) - Number(sessionKey(a.scope, a.id) === focused))
    for (const { scope, id } of working) {
      const key = sessionKey(scope, id)
      let entry = entries.get(key)
      if (entry?.active) continue
      const active = [...entries].filter(([, row]) => row.active)
      if (active.length >= MAX_ACTIVE) {
        if (key !== focused) continue
        entries.delete(active.at(-1)[0])
      }
      if (!entry) {
        entry = { scope, id, generation: 0, at: 0 }
        entries.set(key, entry)
      }
      transition(entry, true)
      if (checkpoints) await checkpoints.pending(scope, id)
    }
  }
  async function collect(entry) {
    const generation = entry.generation
    const started = time()
    const { signal } = lifetime
    const ticket = checkpoints?.begin()
    if (!entry.active) entry.finalReads--
    try {
      const data = await read(entry.scope, entry.id, signal)
      signal.throwIfAborted()
      if (generation !== entry.generation || entry.at > started) return
      if (!entry.active) {
        const tail = data.rows.findLast(row => row.type === 'assistant')
        if (data.running || !tail?.ended || !tail.usage) {
          if (entry.finalReads) return
          if (data.running || !tail?.ended) {
            onUnavailable?.(entry.scope, entry.id, ticket)
            return
          }
        }
        await checkpoints?.settle(entry.scope, entry.id, data, ticket, signal)
        if (generation !== entry.generation || signal.aborted) return
        entry.finalReads = 0
      }
      entry.snapshot = data
      entry.at = time()
      onSample?.(entry.scope, entry.id, data, ticket, !entry.active)
    } catch {
      if (generation === entry.generation && !signal.aborted && !entry.finalReads)
        onUnavailable?.(entry.scope, entry.id, ticket)
    } finally {
      if (generation === entry.generation)
        entry.due = time() + (entry.active ? cadence(entry) : FINAL_DELAYS[FINAL_DELAYS.length - entry.finalReads] ?? 0)
    }
  }
  async function pump() {
    if (busy || lifetime.signal.aborted) return
    busy = true
    let retryAt = 0
    try {
      if (
        all ||
        pending.size ||
        (time() - lastRoster >= 60000 && [...entries.values()].some((e) => e.active))
      ) {
        const refreshAll = all || time() - lastRoster >= 60000
        const ids = new Set(pending)
        all = false
        pending.clear()
        await reconcile(refreshAll, ids)
        if (refreshAll) lastRoster = time()
      }
      if (all || pending.size || lifetime.signal.aborted) return
      const due = [...entries.values()]
        .filter((e) => (e.active || e.finalReads > 0) && e.due <= time())
        .sort((a, b) => a.due - b.due)[0]
      if (due) await collect(due)
      const settled = [...entries]
        .filter(([, e]) => !e.active && !e.finalReads)
        .sort((a, b) => b[1].at - a[1].at)
      for (const [key] of settled.slice(24)) entries.delete(key)
    } catch {
      all = true
      retryAt = time() + PERIOD
    } finally {
      busy = false
      if (all || pending.size) schedule(Math.max(time() + 100, retryAt))
      else {
        const next = [...entries.values()].filter((e) => e.active || e.finalReads > 0).map((e) => e.due)
        if (next.length) schedule(Math.max(time() + 150, Math.min(...next)))
      }
    }
  }
  schedule(time())
  return {
    projectAgents,
    focus(scope, id) {
      const next = id && sessionKey(scope, id)
      if (next === focused) return
      focused = next
      const entry = entries.get(next)
      if (entry?.active) entry.due = Math.min(entry.due, time() + cadence(entry))
      all = true
      schedule(time())
    },
    changed(event) {
      const ids = statusWorkspaceIds(event)
      if (ids.length && event.sessionId) {
        const state = event.mainAgent?.state ?? event.state
        const keys = ids.map(ws => eventKey(ws, event.sessionId))
        const received = Number.isFinite(event.receivedAt) ? event.receivedAt : time()
        const stamp = event.mainAgent?.stateStartedAt ?? event.stateStartedAt
        const started = Number.isFinite(stamp) && stamp > 0 ? stamp : undefined
        if (!['working','done','waiting','blocked'].includes(state) ||
            keys.some(key => {
              const prior = events.get(key)
              return prior && (received < prior.received || started < prior.started)
            })) return
        const change = { received, state, at: time(), started, handled: keys.some(key => {
          const prior = events.get(key)
          return prior?.handled && prior.state === state &&
            (started ? prior.started === started : prior.received === received)
        }) }
        for (const key of keys) {
          events.delete(key)
          events.set(key, change)
          if (events.size > 256) events.delete(events.keys().next().value)
        }
        for (const entry of entries.values()) {
          if (!ids.includes(entry.scope.workspaceId) || entry.id !== event.sessionId) continue
          if (state !== 'working') transition(entry, false)
          else if (!entry.active) {
            // Cancel an in-flight settlement immediately. Let reconcile enforce the
            // concurrency limit and mark the new turn pending before sampling it.
            entry.generation++
            entry.finalReads = 0
            entry.snapshot = null
          }
        }
      }
      if (ids.length) for (const ws of ids) pending.add(ws)
      else all = true
      schedule(time() + 100)
    },
    snapshot(scope, id, working) {
      const entry = entries.get(sessionKey(scope, id))
      if (
        !entry?.snapshot ||
        (working !== undefined && working !== entry.active) ||
        entry.finalReads > 0 ||
        (entry.active && time() - entry.at > 1500)
      )
        return null
      return entry.snapshot
    },
    sampled(scope, id, data) {
      const entry = entries.get(sessionKey(scope, id))
      if (entry?.active) {
        entry.snapshot = data
        entry.at = time()
        entry.due = entry.at + cadence(entry)
      }
    },
    dispose() {
      lifetime.abort()
      cancel(timer)
      entries.clear()
      events.clear()
    }
  }
}
