import { createHash } from 'node:crypto'
import { scopeFrom } from '../../../lib/opencode.mjs'
import { listedNativeAgy } from '../../../lib/metrics-core/agy-local-usage.mjs'
import { resolveFocus } from '../../../lib/metrics-core/focus.mjs'
import { directoryKey, sessionKey } from '../../../lib/metrics-core/identity.mjs'

import { exportedHarness, exportedReading, metricsHarness as supports, watchExport } from './exports.mjs'
const scopeKey = s => 'metrics.pin.' + createHash('sha256').update(JSON.stringify([s.workspaceId, directoryKey(s.directory), s.runtime])).digest('hex')
const validId = id => typeof id === 'string' && /^[\w-]{1,180}$/.test(id)
export function followChat(orca, { bar, checkpoints, snapshots, background, read, notify, onReceipt, readExport = exportedReading, makeScope = scopeFrom, observeScope, agyChatFor }) {
  let generation = 0, target, source, context, controller, stopped = false
  let clickRead, revision = 0
  let unwatch, prefsKey, pin, ready, writes = Promise.resolve()
  let codexRefresh, settleTimer
  const verified = new Map()
  function cancel() { clearTimeout(settleTimer); codexRefresh = undefined; clickRead?.abort(); clickRead = undefined; unwatch?.(); unwatch = undefined; controller?.abort(); controller = undefined }
  function clear(available = false) {
    const changed = !!target
    if (changed) revision++
    cancel()
    target = source = undefined
    background.focus()
    void bar.clear(available)
    if (changed && !stopped) notify?.()
  }
  async function display(next, scope, localOnly = false) {
    if (!next) { clear(scope.eligible); return }
    const current = { workspaceId: scope.workspaceId, directory: scope.directory, runtime: scope.runtime, metricsDirectory: scope.metricsDirectory, harness: next.harness }
    current.nativeAgy = next.harness === 'antigravity' && listedNativeAgy(scope, next.id)
    if (current.nativeAgy) current.agyChat = agyChatFor?.(scope.workspaceId, next.id)
    const reasonChanged = next.mode === 'recent' && target?.mode === 'inferred' ||
      next.mode === 'inferred' && target?.mode === 'recent'
    const recentStateChanged = target?.recentState !== next.recentState
    const same = source && sessionKey(current, next.id) === sessionKey(source, target.id) &&
      current.nativeAgy === source.nativeAgy && current.agyChat === source.agyChat && current.metricsDirectory === source.metricsDirectory && (next.mode === target.mode || reasonChanged) && next.chat === target.chat && next.terminal === target.terminal
    if (!same) { revision++; cancel() }
    source = current
    target = next
    if (same && (reasonChanged || recentStateChanged)) notify?.()
    if (!next.id) {
      background.focus()
      void bar.pending(next.title)
      if (!same) notify?.()
      return
    }
    if (exportedHarness(next.harness)) {
      if (!same) background.focus()
      bar.bind(current, next.id, next.title, next.mode)
      const bindingRevision = revision
      const refresh = async (changed = false) => {
        if (!stopped && bindingRevision === revision && bar.matches(current, next.id)) {
          let receipt
          try { receipt = await readExport(current, next.id) }
          catch {
            if (bindingRevision === revision) void bar.unavailable(current, next.id)
            return
          }
          if (stopped || bindingRevision !== revision || !bar.matches(current, next.id)) return
          void bar.update(current, next.id, receipt)
          if (changed) onReceipt?.(current, next.id)
        }
      }
      if (!same || !unwatch) {
        if (next.harness === 'codex') codexRefresh = () => refresh(true)
        unwatch = watchExport(current, next.id, () => refresh(true), snapshots)
        refresh()
        if (next.mode !== 'manual') notify?.()
      }
      return
    }
    background.focus(current, next.id)
    bar.bind(current, next.id, next.title, next.mode)
    if (!same && next.mode !== 'manual') notify?.()
    if (same && controller) return
    const own = new AbortController()
    controller = own
    const { signal } = own
    try {
      const saved = await checkpoints.lookup(current, next.id)
      signal.throwIfAborted()
      if (saved?.summary) await bar.update(current, next.id, { ...saved, persisted: true })
      signal.throwIfAborted()
      const hot = background.snapshot(current, next.id)
      if (hot) await bar.update(current, next.id, hot)
      const key = sessionKey(current, next.id)
      const age = Date.now() - (verified.get(key) ?? -Infinity)
      if (localOnly || (hot && Date.now() - hot.at < 2500) ||
          age < (next.working || saved?.pending ? 2500 : 60000)) return
      const ticket = checkpoints.begin()
      const data = await read(current, next.id, signal)
      signal.throwIfAborted()
      verified.delete(key); verified.set(key, Date.now())
      if (verified.size > 96) verified.delete(verified.keys().next().value)
      background.sampled(current, next.id, data)
      await bar.update(current, next.id, data, ticket)
      if (!data.running && !next.working) await checkpoints.settle(current, next.id, data, ticket, signal)
    } catch { if (!signal.aborted) void bar.unavailable(current, next.id) }
    finally { if (controller === own) controller = undefined }
  }
  function change(next) {
    ready = observe(next)
    return ready
  }
  async function observe(next) {
    const ticket = ++generation
    if (stopped) return
    if (context?.workspaceId !== next?.workspaceId) { observeScope?.(undefined); clear(); prefsKey = pin = undefined }
    context = next
    if (!next?.workspaceId) { clear(); return }
    // Drop the former binding immediately on positive evidence of another focused agent.
    const active = next.activeAgent
    if (!pin && target && active && (active.agent !== target.harness || !supports(active.agent) || active.providerSessionId !== target.id ||
        (active.orcaSessionId && target.chat && active.orcaSessionId !== target.chat))) clear()
    try {
      const [ws, roster, settings] = await Promise.all([orca.host.call('workspace.list'),
        orca.host.call('agents.list', { workspaceId: next.workspaceId }), orca.settings.get()])
      if (ticket !== generation || stopped) return
      const scope = await makeScope(next, ws.workspaces, roster.agents, supports)
      if (ticket !== generation || stopped) return
      if (!scope.directory) { observeScope?.(undefined); clear(); return }
      scope.runtime = settings.cliPath || ''
      scope.metricsDirectory = settings.metricsDirectory || ''
      observeScope?.(scope)
      const key = scopeKey(scope)
      if (prefsKey !== key) {
        await writes
        const raw = await orca.storage.get(key)
        if (ticket !== generation || stopped) return
        const saved = typeof raw === 'string' && raw ? JSON.parse(raw) : null
        pin = supports(saved?.harness) && validId(saved?.id) ? saved : undefined
        prefsKey = key
      }
      const prior = source && scopeKey(source) === key && target?.mode !== 'manual' ? target : undefined
      const focus = resolveFocus(next, scope, pin, prior, supports)
      if (!focus && !pin && active && !supports(active.agent)) { clear(); return }
      void display(focus, scope)
    } catch {
      if (!stopped && ticket === generation && target?.id) void bar.unavailable(source, target.id)
      return false
    }
  }
  async function setPin(scope, value) {
    if (stopped || context && scope.workspaceId !== context.workspaceId) return false
    if (value && (!supports(value.harness) || !validId(value.id))) return false
    const key = scopeKey(scope)
    if (prefsKey === key && value && pin?.id === value.id && pin.harness === value.harness &&
        pin.terminal === value.terminal && pin.archived === value.archived) return true
    ++generation
    prefsKey = key
    pin = value
    const job = writes.then(() => orca.storage.set(key, JSON.stringify(value ?? null)))
    writes = job.catch(() => {})
    if (value) void display(resolveFocus(context, scope, value, undefined, supports), scope, true)
    else { clear(); void change(context) }
    try { await job }
    catch (error) {
      if (!stopped && prefsKey === key && pin === value) {
        prefsKey = pin = undefined
        clear()
        void change(context)
      }
      throw error
    }
    return true
  }
  async function refreshSelected(before) {
    const bound = source, selected = target
    if (!bound || !selected?.id) return '已刷新会话列表，再点可打开监控。'
    clickRead?.abort()
    const own = new AbortController()
    clickRead = own
    try {
      const id = selected.id
      if (exportedHarness(bound.harness)) {
        const result = await readExport(bound, id, true)
        own.signal.throwIfAborted()
        await bar.update(bound, id, result)
        onReceipt?.(bound, id)
        if (!result.at) return '已检查当前会话，尚无可核实的读数。'
        return before === bar.fingerprint() ? '暂无新读数' : '已刷新当前会话的指标'
      }
      const ticket = checkpoints.begin()
      const data = await read(bound, id, own.signal)
      own.signal.throwIfAborted()
      background.sampled(bound, id, data)
      await bar.update(bound, id, data, ticket)
      if (!data.running && !selected.working) await checkpoints.settle(bound, id, data, ticket, own.signal)
      onReceipt?.(bound, id)
      return before === bar.fingerprint() ? '暂无新读数' : '已刷新当前会话的指标'
    } catch {
      if (!own.signal.aborted) void bar.unavailable(bound, selected.id)
      return own.signal.aborted ? '会话已切换。' : '本次未能读取当前会话，再点可打开监控。'
    } finally { if (clickRead === own) clickRead = undefined }
  }
  const initial = generation
  ready = orca.host.call('workspace.readContext').then(next => {
    if (initial === generation) return change(next)
  }).catch(() => {})
  return {
    change, setPin, refreshSelected, revision: () => revision,
    watchStatus: () => unwatch?.status?.() || (target?.working ? 'polling' : 'idle'),
    rosterChanged(ids, event) {
      if (codexRefresh && ids.includes(source?.workspaceId) && target?.id === event?.sessionId &&
          (event.mainAgent?.state ?? event.state) === 'done') {
        // A completed turn may reach the host shortly before Codex flushes the usage row.
        clearTimeout(settleTimer)
        settleTimer = setTimeout(codexRefresh, 1000)
      }
      if (context?.workspaceId && ids.includes(context.workspaceId) && !pin && !Object.hasOwn(context, 'activeAgent'))
        void change(context)
    },
    ready: () => ready, explicit: ws => !!context && context.workspaceId === ws && Object.hasOwn(context, 'activeAgent'), current: scope => source && scopeKey(scope) === scopeKey(source) ? target : undefined,
    mode: scope => pin && prefsKey === scopeKey(scope) ? 'manual' : 'auto',
    settingsChanged() { clear(); prefsKey = pin = undefined; void change(context) },
    dispose() { stopped = true; ++generation; clear() }
  }
}
