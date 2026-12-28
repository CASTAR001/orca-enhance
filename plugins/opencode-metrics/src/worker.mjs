import { exportedHarness, exportedReading, metricsHarness, manageCodexReceiver } from './exports.mjs'
import { createNativeAgy } from './native-agy.mjs'
import { readScope, scopeFrom, selectAgent, executable, createClient, failure, sameDirectory } from '../../../lib/opencode.mjs'
import { createMetricsBar } from './status-bar.mjs'
import { startBackground } from './background.mjs'
import { createCheckpoints } from './checkpoints.mjs'
import { createSource } from './source.mjs'
import { openPluginPanel } from '../../../lib/open-plugin-panel.mjs'
import { followChat } from './follow-chat.mjs'
import { statusWorkspaceIds } from '../../../lib/metrics-core/identity.mjs'
import { createCodexSnapshots } from '../../../lib/metrics-core/codex-snapshots.mjs'
import { summarize } from '../../../session-metrics/src/metrics.js'

function priorRates(records, id, model) {
  const byModel = new Map()
  for (const record of records) {
    if (record.id === id) continue
    for (const ref of record.refs || []) {
      if (model && ref.model !== model) continue
      if (!byModel.has(ref.model) || byModel.get(ref.model).at < ref.at) byModel.set(ref.model, ref)
    }
  }
  return [...byModel.values()].sort((a, b) => b.at - a.at)
}

async function readMetricScope(host, signal, makeScope) {
  const scope = await readScope(host, signal, metricsHarness, makeScope)
  const seen = new Set(), duplicates = new Set()
  for (const a of scope.candidates) {
    if (seen.has(a.id)) duplicates.add(a.id)
    seen.add(a.id)
  }
  for (const a of scope.candidates) if (duplicates.has(a.id)) {
    a.id = JSON.stringify([a.harness, a.sessionId, a.terminalId])
    a.title += ' · ' + a.harness
  }
  const names = new Set(), repeatedNames = new Set()
  for (const row of scope.candidates) {
    if (names.has(row.title)) repeatedNames.add(row.title)
    names.add(row.title)
  }
  for (const row of scope.candidates) {
    if (repeatedNames.has(row.title)) row.title += ' · ' + (row.sessionId || row.terminalId)
  }
  return scope
}

let stop
export function startMetrics(orca, { clientFactory = createClient, locate = executable, openPanel = openPluginPanel,
  now = () => performance.now() } = {}) {
  let binding, workspaceId, selected, selectedSession, inflight
  let controller = new AbortController(), lastData, choosing
  const handles = []
  const receiver = manageCodexReceiver(orca)
  const checkpoints = createCheckpoints(orca.storage)
  const snapshots = createCodexSnapshots(orca.storage)
  const bar = createMetricsBar(orca.host)
  const read = createSource({ clientFactory, locate, checkpoints })
  const background = startBackground(orca, { read, checkpoints, onUnavailable: bar.unavailable,
    onSample(source, id, data, ticket, final) {
      void bar.update(source, id, data, ticket)
      if (final && bar.matches(source, id)) receiptChanged(source, id, true)
    } })
  void bar.clear()
  const receiptChanged = (source, id, settled = false) => orca.panels.post('export-updated', { workspaceId: source.workspaceId, harness: source.harness, id, settled })
  const native = createNativeAgy(orca, (source, id) => {
    const bound = { ...source, harness: 'antigravity' }
    if (bar.matches(bound, id)) void readExport(bound, id).then(data => bar.update(bound, id, data))
    receiptChanged(bound, id)
  })
  async function makeScope(ctx, workspaces, agents) {
    await snapshots.ready
    agents = background.projectAgents(ctx.workspaceId, agents)
    const scope = scopeFrom(ctx, workspaces, agents, metricsHarness)
    if (!scope.directory || !agents.some(a => a.agent === 'antigravity' && !a.sessionId && !a.terminalId)) return scope
    return scopeFrom(ctx, workspaces, await native.restoreRoster(ctx.workspaceId, agents), metricsHarness)
  }
  const readExport = (source, id, force, panelSignal, older) => native.reading(source, id, exportedReading(source, id, snapshots, older), force, panelSignal)
  const follow = followChat(orca, { bar, checkpoints, snapshots, background, read,
    makeScope, readExport, observeScope: native.observe, agyChatFor: native.chatFor, onReceipt: receiptChanged,
    notify: () => orca.panels.post('focus-changed', {}) })
  let opening, openIntent, clickNumber = 0
  function describe(scope) {
    const target = follow.current(scope)
    return { mode: follow.mode(scope), origin: target?.mode, recent: target?.recentState,
      watch: follow.watchStatus(), stale: bar.stale(), snapshotError: target?.harness === 'codex' && snapshots.failed() }
  }
  function invalidate(reset) {
    controller.abort(); controller = new AbortController(); inflight = undefined
    if (reset) {
      binding = selected = selectedSession = lastData = undefined
    }
    orca.panels.post('invalidated', { localOnly: reset })
  }
  async function view(record, filter) {
    const { source, rows: existingRows, ...data } = record
    const model = data.summary.models.includes(filter?.model) ? filter.model : ''
    const since = Number.isFinite(filter?.since) ? filter.since : -Infinity
    let rows = existingRows
    const legacy = !Object.hasOwn(data.summary, 'lastUsage') || !Array.isArray(data.summary.history)
    if ((legacy || model || Number.isFinite(since)) && data.persisted && !rows && data.canFilter) {
      rows = (await checkpoints.seed(source, data.session.id))?.rows
    }
    if (legacy && rows) data.summary = summarize(rows, { running: data.running, complete: data.complete })
    return { ...data, hasData: true, barBound: bar.matches(source, data.session.id), filtered: rows && summarize(rows, { model, since, running: data.running, complete: data.complete }) }
  }
  async function sample(signal, fullHistory, localOnly, archive, filter, choice, pinChoice, forceRead, expectedWorkspace) {
    const scope = await readMetricScope(orca.host, signal, makeScope)
    signal.throwIfAborted()
    if (expectedWorkspace && expectedWorkspace !== scope.workspaceId) return { scope, error: '工作区已切换。' }
    if (workspaceId !== scope.workspaceId) {
      workspaceId = scope.workspaceId
      selected = selectedSession = binding = lastData = undefined
    }
    const settings = await orca.settings.get()
    const runtime = settings.cliPath || ''
    scope.metricsDirectory = settings.metricsDirectory || ''
    await follow.ready()
    signal.throwIfAborted()
    const identity = { ...scope, runtime }
    Object.assign(scope, describe(identity))
    const current = follow.current(identity)
    if (!choice && !archive && current?.archived) archive = { ...current, workspaceId: scope.workspaceId }
    const archives = localOnly || archive ? [] : lastData?.scope.workspaceId === scope.workspaceId ? lastData.archives || [] : []
    if (scope.directory && (localOnly || archive)) {
      for (const harness of ['opencode', 'opencode2']) {
        for (const r of await checkpoints.list({ ...scope, runtime, harness })) {
          if (r.summary?.counted || r.summary?.missing) archives.push({ id: r.id, harness, model: r.summary.latestModel, at: r.at })
        }
      }
      archives.sort((a, b) => b.at - a.at)
    }
    signal.throwIfAborted()
    if (choice && choice.workspaceId !== scope.workspaceId) return { error: '工作区已切换，请重新选择会话。' }
    let agent
    const archived = archive?.workspaceId === scope.workspaceId && archive && archives.find(a => a.id === archive.id && a.harness === archive.harness)
    if (!archive && !choice && !current && scope.otherWorking)
      return { scope, archives, error: '工作区内还有未能识别的活动会话，可从上方选择。' }
    if (!archive && !choice && !current && follow.explicit(scope.workspaceId))
      return { scope, archives, error: '当前没有聚焦的受支持对话，可手动选择。' }
    if (archive && !archived) {
      return { scope, archives, error: '已保存的会话已变化，请重新选择。' }
    }
    if (archived) {
      const known = scope.candidates.find(a => a.harness === archived.harness && a.sessionId === archived.id)
      agent = { harness: archived.harness, sessionId: archived.id, title: known?.title || archived.id }
    } else if (current && (!choice || !choice.agentId && choice.sessionId && choice.sessionId === current.id)) {
      agent = scope.candidates.find(a => a.harness === current.harness &&
        (current.id && a.sessionId === current.id || current.terminal && a.terminalId === current.terminal)) ||
        { harness: current.harness, title: current.title }
      if (!current.id && (current.mode === 'auto' || !current.terminal)) return { scope, agentId: agent.id, waiting: true, pendingSession: true, references: [] }
      agent = { ...agent, sessionId: current.id }
    } else {
      try { agent = selectAgent(scope, choice?.agentId ?? (choice ? selected : undefined),
        'Orca 未指明当前标签，现有活动记录也无法区分会话。可从上方选择。') }
      catch (error) {
        if (!choice) binding = lastData = undefined
        return { scope, archives, ...failure(error) }
      }
    }
    signal.throwIfAborted()
    const source = { ...scope, runtime, harness: agent.harness }
    if (choice && !archived) {
      if (choice.agentId && agent.id !== choice.agentId || choice.sessionId && agent.sessionId && agent.sessionId !== choice.sessionId) {
        return { scope, error: '会话已变化，请重新选择。' }
      }
      if (selected !== agent.id || selectedSession !== choice.sessionId) {
        lastData = undefined
      }
      selected = agent.id
      selectedSession = choice.sessionId
    }
    binding = archived ? undefined : agent
    const id = agent.sessionId || (!exportedHarness(agent.harness) && agent.id === selected ? selectedSession : null)
    const saved = !exportedHarness(agent.harness) && (localOnly || choice) && id ? await checkpoints.lookup(source, id) : undefined
    signal.throwIfAborted()
    const wantsPin = choice && pinChoice && id
    async function pinSelected() {
      if (!await follow.setPin(source, { id, harness: agent.harness, terminal: agent.terminalId || null,
        archived: !!archived })) throw Error('工作区已切换。')
      Object.assign(scope, describe(identity))
      signal.throwIfAborted()
    }
    if (exportedHarness(agent.harness)) {
      lastData = undefined
      if (!id) return { scope, agentId: agent.id, pendingSession: true }
      if (wantsPin) await pinSelected()
      signal.throwIfAborted()
      const data = await readExport(source, id, forceRead, signal, fullHistory)
      signal.throwIfAborted()
      await bar.update(source, id, data)
      signal.throwIfAborted()
      return { scope, agentId: agent.id, session: { id, title: agent.title || id }, ...data, warning: agent.harness === 'codex' ? receiver.warning() : undefined, hasData: !!data.at }
    }
    // A terminal-only choice has no host proof of its provider session yet.
    const verifyBeforePin = wantsPin && !agent.sessionId && !saved?.summary
    if (wantsPin && !verifyBeforePin) await pinSelected()
    if (choice && !localOnly && saved?.summary) await bar.update(source, id, { ...saved, persisted: true })
    signal.throwIfAborted()
    if (localOnly) {
      const records = await checkpoints.list(source)
      signal.throwIfAborted()
      const header = { scope, agentId: agent.id, archives, archived: !!archived, working: agent.state === 'working',
        session: id ? { id, title: agent.title || id } : undefined }
      if (saved?.summary && (saved.summary.counted || saved.summary.missing)) {
        lastData = { ...header, source, summary: saved.summary, complete: saved.complete,
          at: saved.at, persisted: true, canFilter: !!saved.rows }
        await bar.update(source, id, lastData)
        signal.throwIfAborted()
        return view(lastData, filter)
      }
      lastData = undefined
      if (!choice || !pinChoice || archived) return { ...header, waiting: true, references: priorRates(records, id) }
      // A deliberate selection reads once when there is no local snapshot.
    }
    if (!id) {
      const client = clientFactory(await locate(runtime), scope.directory)
      const result = await client('get', '/api/session', { directory: scope.directory, limit: 50, archived: false }, undefined, signal)
      return { scope, agentId: agent.id, sessions: (result.data || []).filter(row => sameDirectory(row.location?.directory, scope.directory))
        .map(row => ({ id: row.id, title: row.title || row.id })), error: '请选择此 OpenCode 终端对应的会话。' }
    }
    const ticket = checkpoints.begin()
    const previousFull = lastData?.session.id === id && lastData.complete
    const candidate = !forceRead && !fullHistory && agent.state === 'working' && background.snapshot(source, id, true)
    const cached = candidate && (!previousFull || candidate.complete) && candidate
    let data
    try {
      if (cached) data = cached
      else {
        data = await read(source, id, signal, fullHistory)
      }
    } catch (error) {
      signal.throwIfAborted()
      void bar.unavailable(source, id, ticket)
      const saved = await checkpoints.lookup(source, id)
      signal.throwIfAborted()
      if (!saved?.summary) return { scope, agentId: agent.id, ...failure(error) }
      lastData = { scope, archives, source, agentId: agent.id, session: { id, title: agent.title || id }, summary: saved.summary,
        complete: saved.complete, at: saved.at, persisted: true, canFilter: !!saved.rows, warning: failure(error).error + ' 已显示上次结算。' }
      await bar.update(source, id, lastData)
      signal.throwIfAborted()
      return view(lastData, filter)
    }
    signal.throwIfAborted()
    if (verifyBeforePin) await pinSelected()
    await bar.update(source, id, data, ticket)
    signal.throwIfAborted()
    if (!cached) background.sampled(source, id, data)
    let warning
    if (!data.running && agent.state !== 'working') {
      try { await checkpoints.settle(source, id, data, ticket, signal) }
      catch { warning = '本次读数未能保存，可重新读取当前会话。' }
    }
    signal.throwIfAborted()
    const knownModel = data.summary.latestModel || data.session.selectedModel
    const empty = !data.running && !data.summary.counted && !data.summary.missing
    const references = !data.summary.speed && (knownModel || empty) ? priorRates(await checkpoints.list(source), id, knownModel) : []
    signal.throwIfAborted()
    if (empty && data.rows.length === 0) {
      lastData = undefined
      return { scope, session: data.session, agentId: agent.id, working: agent.state === 'working', waiting: true, references }
    }
    lastData = { scope, archives, archived: !!archived, source, agentId: agent.id, working: agent.state === 'working', references, warning, ...data }
    return view(lastData, filter)
  }
  // Desktop preserves undefined over IPC, then checks plugin.request results as JSON.
  // Project the small panel response here, after the collector has removed measurement rows.
  const handlePanel = (name, handler) => orca.panels.handle(name, async (...args) =>
    JSON.parse(JSON.stringify(await handler(...args))))
  async function openMonitor() {
    if (opening) return opening
    const task = (async () => {
      const ctx = await orca.host.call('workspace.readContext')
      if (!ctx?.workspaceId) return '请先选择本机工作区。'
      const intent = { workspaceId: ctx.workspaceId, token: ++clickNumber }
      openIntent = intent
      try {
        if (!await openPanel('local.opencode-metrics', 'metrics')) throw Error('请从右侧栏打开「缓存与速度」。')
        if (openIntent === intent) orca.panels.post('open-monitor', {})
        return '已打开缓存与速度'
      } catch (error) {
        if (openIntent === intent) openIntent = undefined
        throw error
      }
    })()
    opening = task
    try { return await task } finally { if (opening === task) opening = undefined }
  }
  let armed, expiry, clickQueue = Promise.resolve(), disposed = false
  function disarm() {
    clearTimeout(expiry)
    armed = undefined
    bar.arm(false)
  }
  function clickBar() {
    const clicked = now()
    // Serialize classification, not the provider read. A fast second click can open the pane.
    const action = clickQueue.then(async () => {
      const ctx = await orca.host.call('workspace.readContext')
      if (!ctx?.workspaceId || disposed) return {}
      const before = bar.fingerprint()
      const observed = await follow.change(ctx)
      if (disposed || (await orca.host.call('workspace.readContext'))?.workspaceId !== ctx.workspaceId) return {}
      const key = JSON.stringify([ctx.workspaceId, follow.revision()])
      if (armed?.key === key && clicked - armed.clicked <= 3000) {
        disarm()
        return { result: openMonitor() }
      }
      clearTimeout(expiry)
      const press = armed = { key, clicked }
      expiry = setTimeout(disarm, 3000)
      bar.arm(true)
      bar.feedback('正在刷新')
      const result = (observed === false ? Promise.resolve('本次未能核实会话，再点可打开监控。') :
        follow.refreshSelected(before)).then(async message => {
        if (armed === press && !disposed && key === JSON.stringify([ctx.workspaceId, follow.revision()])) {
          await bar.feedback(message === '已刷新当前会话的指标' ? '已刷新'
            : message.startsWith('已刷新会话列表') ? '待选会话' : message === '暂无新读数' ? message :
              bar.stale() ? '读取失败，保留旧值' : '暂未取得新读数', 1800)
        }
        return message
      })
      return { result }
    })
    clickQueue = action.catch(() => {})
    return action.then(a => a.result || '请先选择本机工作区。')
  }
  handles.push(orca.commands.register('metrics.click', clickBar), orca.commands.register('metrics.open', openMonitor), handlePanel('take-open', async () => {
    const ctx = await orca.host.call('workspace.readContext')
    if (!openIntent || openIntent.workspaceId !== ctx?.workspaceId) return { refresh: false }
    return { refresh: true, ...openIntent }
  }), handlePanel('auto', async (input, context) => {
    const scope = await readMetricScope(orca.host, context.signal, makeScope)
    if (!scope.directory || input?.workspaceId !== scope.workspaceId) return { error: '工作区已变化。' }
    scope.runtime = (await orca.settings.get()).cliPath || ''
    await follow.setPin(scope, undefined)
    selected = selectedSession = undefined
    return { ok: true }
  }), handlePanel('sample', async (input, context) => {
    // Consume at the actual request, since a frame may disappear after take-open.
    if (input?.fromBar) {
      if (!openIntent || input.token !== openIntent.token || input.workspaceId !== openIntent.workspaceId)
        return { claimed: true }
      openIntent = undefined
    }
    if (input?.choice || input?.fromBar) {
      controller.abort()
      controller = new AbortController()
    } else if (inflight) return { busy: true }
    const signal = AbortSignal.any([controller.signal, context.signal])
    const task = sample(signal, input?.fullHistory === true, input?.localOnly === true, input?.archive, input?.filter, input?.choice, input?.pin !== false, input?.fromBar === true, input?.workspaceId)
    inflight = task
    if (input?.choice) choosing = task
    try {
      const result = await task
      if (result.scope && result.session && result.scope.workspaceId === workspaceId)
        result.scope.stale = bar.stale()
      return result
    } catch (error) { return signal.aborted ? { cancelled: true } : failure(error) }
    finally {
      if (inflight === task) inflight = undefined
      if (choosing === task) choosing = undefined
    }
  }), handlePanel('filter', async input => {
    const data = lastData
    if (!data || input?.sessionId && (data.session.id !== input.sessionId || data.scope.workspaceId !== input.workspaceId || data.agentId !== input.agentId)) return { loading: true }
    return view(data, input)
  }), orca.events.on('workspace.changed', event => {
    if (openIntent && event?.context?.workspaceId !== openIntent.workspaceId) openIntent = undefined
    background.changed()
    void follow.change(event?.context)
    if (workspaceId && event?.context?.workspaceId === workspaceId) {
      orca.panels.post('roster-changed', {})
      return
    }
    invalidate(true)
  }), orca.settings.onDidChange(() => {
    void receiver.configure()
    background.changed()
    follow.settingsChanged()
    invalidate(true)
  }),
  orca.events.on('agent.status.changed', event => {
    native.status(event)
    background.changed(event)
    const ids = statusWorkspaceIds(event)
    follow.rosterChanged(ids, event)
    if (ids.length && workspaceId && !ids.includes(workspaceId)) return
    const matches = event.sessionId && binding?.sessionId
      ? event.sessionId === binding.sessionId
      : event.terminalId && event.terminalId === binding?.terminalId
    if (!matches) {
      orca.panels.post('roster-changed', {})
      return
    }
    if (!choosing) invalidate(false)
  }), handlePanel('roster', async (_, context) => {
    const scope = await readMetricScope(orca.host, context.signal, makeScope)
    return { ...scope, ...describe({ ...scope, runtime: (await orca.settings.get()).cliPath || '' }) }
  }))
  return () => { disposed = true; clearTimeout(expiry); native.dispose(); void receiver.dispose(); follow?.dispose(); background.dispose(); controller.abort(); handles.forEach(handle => handle.dispose()) }
}
export default function activate(orca) {
  stop = startMetrics(orca)
}
export function deactivate() { stop?.(); stop = undefined }
