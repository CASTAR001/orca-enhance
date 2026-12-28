import { codexReceipt, watchLocalCodexUsage } from '../../../lib/metrics-core/codex-local-usage.mjs'
import { watch } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { basename, isAbsolute } from 'node:path'
import { snapshotDirectory, privateDirectory, prepareExportStore } from '../../../lib/metrics-core/export-store.mjs'
import { watchLocalAgyUsage } from '../../../lib/metrics-core/agy-local-usage.mjs'
import { readAgySnapshot } from '../../../lib/metrics-core/agy-statusline.mjs'
import { createCodexMetricsReceiver } from '../../../lib/metrics-core/codex-receiver.mjs'
import { captureCodexSnapshot, readCodexSnapshot } from '../../../lib/metrics-core/codex-otlp.mjs'

export const exportedHarness = harness => harness === 'codex' || harness === 'antigravity'
export const metricsHarness = harness => harness === 'opencode' || harness === 'opencode2' || exportedHarness(harness)
export const harnessName = harness => ({ codex: 'Codex', antigravity: 'AGY', opencode: 'OpenCode', opencode2: 'OpenCode 2' })[harness]

export function exportedReading(scope, id, snapshots, older = false) {
  const store = scope.metricsDirectory
  const label = harnessName(scope.harness)
  const codex = scope.harness === 'codex'
  const empty = { external: label, at: 0, summary: { hit: null, speed: null }, canFilter: false }
  // A newer read can legitimately show an older retained turn.
  if (codex) empty.readAt = Date.now()
  const { sample: local, revertedAt, unavailable, limited, restored, history, moreHistory } = codex ?
    codexReceipt(id, scope.directory, undefined, snapshots, older) : {}
  if (codex) {
    empty.sourceLabel = 'Codex 本地记录'
    if (history?.length) empty.history = history
    if (moreHistory) empty.moreHistory = true
    if (limited) empty.limited = true
    if (restored) empty.restored = true
  }
  if (unavailable) return { ...empty, note: '暂时无法核实这条 Codex 对话的当前记录。' }
  if (revertedAt && !local && !store) return { ...empty, note: '回退后暂无可用读数，等待下一次请求。' }
  if (!local && (!store || !isAbsolute(store))) return { ...empty, note: limited ? '已查到本次读取上限，尚无可核实的用量。' :
    codex ? '尚未找到本对话的 Codex 用量记录，可在请求完成后刷新。' : '请在插件设置中指定采集器的私有指标目录。' }
  let row
  try { if (store && isAbsolute(store)) row = codex ? readCodexSnapshot(store, id) : readAgySnapshot(store, scope.directory, id) }
  catch { if (!local) return { ...empty, note: '暂时无法读取指标目录。' } }
  // OTLP is keyed by thread, so it may still contain either a discarded request
  // or its speed carried forward into a more recent usage-only snapshot.
  if (revertedAt && row) {
    if (row.observedAt <= revertedAt) row = undefined
    else if (row.tpsObservedAt <= revertedAt) row = { ...row, tps: null, tpsObservedAt: null }
  }
  const remote = row
  if (local?.observedAt && (!row || local.observedAt >= row.observedAt)) {
    row = { ...row, observedAt: local.observedAt, lastRequestHit: local.lastRequestHit, current: local.current }
  }
  // Keep the response-level meter when it covers this same turn.
  if (local?.tps && (!row?.tps || local.tpsStartedAt > row.tpsObservedAt)) {
    row = { ...row, tps: local.tps, tpsObservedAt: local.tpsObservedAt, tpsBasis: local.tpsBasis }
  }
  if (!row) return { ...empty, note: codex ? '尚未取得本对话的用量记录，可在请求完成后刷新。' : '等待这条 AGY 对话的终端状态行采样。' }
  // The exported request may arrive before the next authoritative local total.
  // Do not add the request ourselves. The next receipt can already include it.
  const tokens = codex ? { current: row.current, total: local?.total,
    lagging: !!local?.total && local.observedAt < row.observedAt } : {
    current: { input: row.counts.input, cached: row.counts.cacheRead, output: row.counts.output },
    total: row.total, source: 'statusLine'
  }
  const timing = {}
  if (codex) {
    if (remote && (!local || remote.observedAt > local.observedAt || remote.tps && remote.tpsObservedAt === row.tpsObservedAt))
      empty.sourceLabel = local ? 'Codex 本地记录与遥测' : 'Codex 遥测'
    if (local?.context && local.context.at >= (row.observedAt || 0)) empty.context = local.context
    if (local?.tpsBasis === 'turn-average') {
      timing.turn = local.tps
      timing.turnAt = local.tpsObservedAt
      timing.ttft = local.ttft
    }
    if (row.tpsBasis === 'first-output-window') timing.generation = row.tps
    if (remote?.ttft != null && remote.observedAt >= (local?.tpsObservedAt || 0)) timing.ttft = remote.ttft
  }
  return { ...empty, tokens, timing, sessionHit: local?.sessionHit, at: Math.max(row.observedAt || 0, row.tpsObservedAt || 0), speedAt: row.tpsObservedAt,
    speedLabel: !codex ? '上次工作区间 TPS' : ({
      'turn-average': '上个回合平均 TPS（含等待）', 'turn-progress': '本回合平均 TPS（截至最近请求，含等待）',
      'request-interval': '最近两笔用量之间的 TPS（含等待）', 'first-output-window': '上次首笔输出至结束 TPS'
    }[row.tpsBasis] || '上次响应平均 TPS（含等待）'),
    summary: { hit: row.lastRequestHit, speed: row.tps == null ? null : { tps: row.tps, approximate: true } } }
}

// Watch only the chosen receipt. The parent watch covers the first publication.
// A synchronous read after installing each watch closes the read/subscribe gap.
export function watchExport(scope, id, onChange, snapshots) {
  const stopReceipt = watchReceipt(scope, id, onChange)
  let receipt = scope.harness === 'codex' && codexReceipt(id, scope.directory, undefined, snapshots)
  const stopLocal = scope.harness === 'codex' && watchLocalCodexUsage(id, scope.directory, next => {
    if (!isDeepStrictEqual(next, receipt)) {
      receipt = next
      onChange()
    }
  }, undefined, snapshots)
  const stopAgy = scope.nativeAgy && watchLocalAgyUsage(id, onChange, undefined, scope.agyChat)
  const stop = () => { stopReceipt(); if (stopLocal) stopLocal(); if (stopAgy) stopAgy() }
  stop.status = () => stopLocal ? stopLocal.status() : stopAgy ? 'events' : 'export'
  return stop
}

function watchReceipt(scope, id, onChange) {
  const store = scope.metricsDirectory
  if (!store || !isAbsolute(store)) return () => {}
  const dir = snapshotDirectory(store, scope.harness, scope.directory, id)
  if (!dir) return () => {}
  let parent, child, timer, retry, closed = false
  function schedule() {
    if (!timer && !closed) timer = setTimeout(() => { timer = undefined; attach(); onChange() }, 60)
  }
  function attach() {
    if (child || closed) return
    try {
      if (!privateDirectory(store) || !privateDirectory(dir)) return
      child = watch(dir, { persistent: false }, schedule)
      child.on('error', () => { child?.close(); child = undefined; schedule() })
    } catch { /* The first receipt may still be on its way. */ }
  }
  function watchRoot() {
    if (closed) return
    try {
      if (!privateDirectory(store)) return
      parent = watch(store, { persistent: false }, (_, name) => {
        if (!name || name === basename(dir)) { child?.close(); child = undefined; schedule() }
      })
      parent.on('error', () => {
        parent?.close(); parent = undefined
        clearTimeout(retry); retry = setTimeout(watchRoot, 5000)
      })
      attach()
    } catch (error) {
      // The collector can create its configured root after the conversation opens.
      if (error.code === 'ENOENT') retry = setTimeout(() => { watchRoot(); if (parent) schedule() }, 5000)
    }
  }
  watchRoot()
  return () => { closed = true; clearTimeout(timer); clearTimeout(retry); child?.close(); parent?.close() }
}

// Settings changes and shutdown may race an outstanding listen. Serialize both
// so a port or directory from a former configuration never remains active.
export function manageCodexReceiver(orca) {
  let revision = 0, receiver, current, queue = Promise.resolve(), stopped = false, issue
  function configure() {
    const at = ++revision
    queue = queue.then(async () => {
      const settings = stopped ? {} : await orca.settings.get()
      if (at !== revision) return
      const port = settings.codexPort, store = settings.metricsDirectory
      const key = port ? JSON.stringify([port, store]) : null
      if (current === key && !issue) return
      if (receiver) await receiver.close()
      receiver = undefined
      current = key
      issue = undefined
      if (!port || stopped) return
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || !store || !isAbsolute(store)) {
        issue = '请核对 Codex 遥测端口和私有指标目录。'
        return
      }
      prepareExportStore(store)
      const next = createCodexMetricsReceiver(null, sample => captureCodexSnapshot(store, sample), { allExported: true })
      await next.listen(port)
      receiver = next
    }).catch(() => { current = undefined; issue = 'Codex 接收器未启动，请核对本机端口和指标目录权限。' })
    return queue
  }
  void configure()
  return { configure, warning: () => issue, dispose() { stopped = true; return configure() } }
}
