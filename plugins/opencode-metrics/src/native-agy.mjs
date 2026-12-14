import { createHash } from 'node:crypto'
import { runDesktopCli } from '../../../lib/open-plugin-panel.mjs'
import { sessionKey, statusWorkspaceIds } from '../../../lib/metrics-core/identity.mjs'
import { listedNativeAgy, readLocalAgyUsage, readAgyPanelUsage } from '../../../lib/metrics-core/agy-local-usage.mjs'
import { streamingSpeed } from '../../../session-metrics/src/sampling.js'

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const storageKey = (scope, id) => 'metrics.agy.turn.' + createHash('sha256')
  .update(sessionKey({ ...scope, harness: 'antigravity', runtime: '' }, id)).digest('hex')

async function query(args, signal) {
  const output = await runDesktopCli(['agent', ...args, '--json'], signal)
  if (!output) return
  const response = JSON.parse(output)
  if (response.ok) return response.result
}

// Only a successfully completed, identified AGY chat is read. Public CLI entries have
// no timestamps. Use the main agent's turn interval and only the final visible answer.
export function createNativeAgy({ storage, host }, publish, cli = query) {
  const turns = new Map(), restored = new Map(), panes = new Map()
  const aliasKey = (workspace, pane) => 'metrics.agy.pane.' + createHash('sha256')
    .update(JSON.stringify([workspace, pane])).digest('hex')
  const stop = new AbortController()
  let scope
  const candidate = id => listedNativeAgy(scope, id)
  function currentTurn(source, id) {
    // Multiple panes can resume the same provider chat. Its latest completed interval
    // is usable only after the public roster independently confirms its end timestamp.
    let latest
    for (const t of turns.values()) {
      if (t.id === id && t.workspaces.includes(source.workspaceId) && (!latest || t.start > latest.start)) latest = t
    }
    return latest
  }
  async function measure(source, t) {
    const signal = stop.signal
    const listed = await cli(['list', '--worktree', 'id:' + t.rawWorkspace, '--state', 'done'], signal)
    const rows = listed?.agents?.filter(row => row.worktreeId === t.rawWorkspace && (!row.hostId || row.hostId === 'local') &&
      row.kind === 'chat' && row.agent === 'antigravity' && row.paneKey === t.pane && uuid.test(row.orcaSessionId))
    if (rows?.length !== 1 || !valid()) return
    const id = rows[0].orcaSessionId
    const page = await cli(['read', 'orca_session_id:' + id, '--limit', '1'], signal)
    const entry = page?.entries?.[0]
    if (!valid() || page?.orcaSessionId !== id || page.kind !== 'chat' || page.agent !== 'antigravity' ||
        page.source !== 'chat' || page.state !== 'done' || page.entries?.length !== 1 ||
        entry?.kind !== 'message' || entry.role !== 'assistant' || entry.shortened || typeof entry.text !== 'string') return
    const roster = await host.call('agents.list', { workspaceId: source.workspaceId }, { signal })
    const matches = roster.agents.filter(a => a.agent === 'antigravity' && a.sessionId === t.id)
    if (matches.length !== 1 || matches[0].terminalId || matches[0].state !== 'done' || matches[0].stateStartedAt !== t.end || !valid()) return
    const tps = streamingSpeed(entry.text.length, t.start, undefined, t.end)
    if (!Number.isFinite(tps)) return
    const value = { at: t.end, tps }
    if (t.value?.at !== value.at || t.value.tps !== tps) {
      await storage.set(storageKey(source, t.id), JSON.stringify(value))
      if (valid()) await storage.set(aliasKey(t.rawWorkspace, t.pane), JSON.stringify({ id: t.id, at: t.end }))
    }
    if (valid()) return value
    function valid() { return !signal.aborted && turns.get(t.pane) === t && currentTurn(source, t.id) === t && scope?.workspaceId === source.workspaceId && candidate(t.id) }
  }
  function settle(source, turn, force = false) {
    if (!turn?.end || stop.signal.aborted) return
    if (turn.job) return turn.job
    if (!force && turn.tried) return
    turn.tried = true
    turn.job = measure(source, turn).then(value => {
      if (value && (turn.value?.at !== value.at || turn.value?.tps !== value.tps)) {
        turn.value = value
        publish(source, turn.id)
      }
    }).catch(() => {}).finally(() => { turn.job = undefined })
    return turn.job
  }
  function observe(next) {
    scope = next
    if (!scope?.directory) return
    for (const row of scope.candidates) {
      if (row.harness === 'antigravity' && candidate(row.sessionId))
        void settle(scope, currentTurn(scope, row.sessionId))
    }
  }
  function status(e) {
    const time = e?.mainAgent?.stateStartedAt
    if (!e?.paneKey || e.terminalId || !e.workspaceId || !Number.isFinite(time) || time <= 0) return
    // Native chat pane addresses carry the Orca chat UUID. Keep the provider
    // association from the same host event, including the initial status replay.
    const chat = /^structured-agent-session-([\da-f-]{36}):([\da-f-]{36})$/i.exec(e.paneKey)
    const known = panes.get(e.paneKey)
    if (known && time < known.at) return
    if (chat && uuid.test(chat[1]) && uuid.test(chat[2])) {
      panes.delete(e.paneKey)
      panes.set(e.paneKey, { chat: chat[1], id: e.sessionId, at: time, workspaces: statusWorkspaceIds(e) })
      if (panes.size > 128) panes.delete(panes.keys().next().value)
    }
    const old = restored.get(e.paneKey)
    if (!e.sessionId && e.mainAgent.state === 'done' && e.mainAgent.outcome === 'success') {
      if (!old || old.at !== time || old.workspace !== e.workspaceId) {
        restored.set(e.paneKey, { pane: e.paneKey, workspace: e.workspaceId, ids: statusWorkspaceIds(e), at: time })
        if (restored.size > 128) restored.delete(restored.keys().next().value)
      }
    } else restored.delete(e.paneKey)
    const prev = turns.get(e.paneKey)
    if (prev && time < (prev.end || prev.start)) return
    const state = e.mainAgent.state
    if (state === 'working' && uuid.test(e.sessionId)) {
      if (prev?.id === e.sessionId && prev.start === time) return
      turns.delete(e.paneKey)
      turns.set(e.paneKey, { pane: e.paneKey, rawWorkspace: e.workspaceId, workspaces: statusWorkspaceIds(e), id: e.sessionId, start: time })
      if (turns.size > 128) turns.delete(turns.keys().next().value)
    } else if (state === 'done' && e.mainAgent.outcome === 'success' && prev?.id && prev.id === e.sessionId && prev.rawWorkspace === e.workspaceId) {
      if (prev.end || time <= prev.start) return
      prev.end = time
      if (scope && prev.workspaces.includes(scope.workspaceId) && candidate(prev.id) && currentTurn(scope, prev.id) === prev)
        void settle(scope, prev)
    } else turns.delete(e.paneKey)
  }
  // A restarted desktop can replay the exact completed pane and timestamp without
  // its provider ID. Restore only a mapping that this plugin previously verified.
  async function restoreRoster(workspace, agents) {
    if (!restored.size) return agents
    return Promise.all(agents.map(async row => {
      if (row.agent !== 'antigravity' || row.terminalId || row.sessionId || row.state !== 'done') return row
      const sameTime = agents.filter(a => a.agent === row.agent && a.stateStartedAt === row.stateStartedAt)
      const matches = [...restored.values()].filter(r => r.ids.includes(workspace) && r.at === row.stateStartedAt)
      if (sameTime.length !== 1 || matches.length !== 1) return row
      const r = matches[0]
      r.lookup ??= Promise.resolve().then(() => storage.get(aliasKey(r.workspace, r.pane)))
        .then(raw => raw ? JSON.parse(raw) : undefined).catch(() => undefined)
      const alias = await r.lookup
      if (restored.get(r.pane) !== r || alias?.at !== r.at || !uuid.test(alias?.id) ||
          agents.some(a => a.agent === row.agent && a.sessionId === alias.id)) return row
      const pane = panes.get(r.pane)
      if (pane && pane.at === r.at && !pane.id) pane.id = alias.id
      return { ...row, sessionId: alias.id }
    }))
  }
  function chatFor(workspace, id) {
    const matches = [...panes.values()].filter(pane => pane.id === id && pane.workspaces.includes(workspace))
    return matches.length === 1 ? matches[0].chat : undefined
  }
  async function reading(source, id, receipt, force, panelSignal) {
    if (source.harness !== 'antigravity') return receipt
    const t = currentTurn(source, id)
    if (source.workspaceId === scope?.workspaceId && candidate(id)) await settle(source, t, force)
    let row
    try { row = JSON.parse(await storage.get(storageKey(source, id))) } catch { /* No verified native sample yet. */ }
    const nativeChat = source.workspaceId === scope?.workspaceId && source.directory === scope?.directory && candidate(id)
    // Read after async speed lookups so a delayed completion cannot replay an older cache sample.
    const chat = nativeChat && chatFor(source.workspaceId, id)
    const detail = nativeChat && panelSignal && await readAgyPanelUsage(id, panelSignal, chat)
    panelSignal?.throwIfAborted()
    const usage = detail || (nativeChat && readLocalAgyUsage(id, undefined, chat))
    const ownSpeed = Number.isFinite(row?.tps) && row.tps > 0 && Number.isFinite(row.at) && row.at > 0 &&
      (!receipt.summary.speed || row.at > receipt.speedAt)
    const at = Math.max(usage?.at || 0, ownSpeed ? row.at : 0, receipt.at)
    return { ...receipt, at, readAt: Date.now(),
      tokens: usage ? detail?.tokens : receipt.tokens,
      sessionHit: usage ? detail?.sessionHit : receipt.sessionHit,
      note: at ? undefined : '等待原生 AGY 完成一轮文字回复，或接收终端状态行采样。',
      hitLabel: usage ? '最近回复命中率' : undefined,
      hitNote: usage?.hit === 0 ? 'AGY 记录为 0，可能是零命中，也可能是模型未上报。' : undefined,
      speedAt: ownSpeed ? row.at : receipt.speedAt,
      speedLabel: ownSpeed || !receipt.speedLabel ? '上次回复折算 TPS（含等待）' : receipt.speedLabel,
      summary: { hit: usage ? usage.hit : receipt.summary.hit,
        speed: ownSpeed ? { tps: row.tps, approximate: true } : receipt.summary.speed } }
  }
  return { observe, status, reading, restoreRoster, chatFor, dispose() { stop.abort(); scope = undefined; turns.clear(); restored.clear(); panes.clear() } }
}
