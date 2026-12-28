import { host, element as el, choices, definitions, numeric, percent, button } from '../../../lib/panel.mjs'
import { tokenTable } from './token-table.mjs'
import { origins } from '../../../lib/metrics-core/reading.mjs'
import { contextPanel, diagnosticPanel, historyPanel, timingPanel } from './reading-panel.mjs'

const main = document.getElementById('main'), selection = document.getElementById('selection')
const filters = document.getElementById('filters')
let latest, model = '', since = -Infinity, signature = '', archive, statusOpen = false, historyOpen = false
const models = choices('模型', [{ id: '', title: '全部模型' }], '', value => { model = value; void applyFilter() })
const dayLabel = el('label', '起始日期'), day = el('input')
day.type = 'date'; day.addEventListener('change', () => {
  since = day.value ? new Date(day.value + 'T00:00:00').getTime() : -Infinity; void applyFilter()
})
dayLabel.append(day); filters.append(models, dayLabel)
function currentFilter() { return { model, since: Number.isFinite(since) ? since : null } }
function resetFilter() {
  model = ''; since = -Infinity; day.value = ''; models.querySelector('select').value = ''
}
async function applyFilter() {
  const generation = epoch
  const filter = currentFilter()
  try {
    const result = await host.plugin.request('filter', { ...filter, sessionId: latest.session.id,
      workspaceId: latest.scope.workspaceId, ...(latest.agentId && { agentId: latest.agentId }) })
    if (generation === epoch && filter.model === model && filter.since === currentFilter().since && result.hasData) show(result)
  }
  catch { main.replaceChildren(el('p', '筛选未完成，请重试。', 'bubble')) }
}

function select(agentId, sessionId) {
  archive = undefined
  resetFilter()
  return refresh(false, true, { workspaceId: latest.scope.workspaceId, agentId, ...(sessionId && { sessionId }) })
}
function readSelected(fullHistory = false, preferSnapshot = false, pin = false) {
  return refresh(fullHistory, preferSnapshot || !!archive, {
    workspaceId: latest.scope.workspaceId,
    ...(latest.agentId && { agentId: latest.agentId }),
    ...(latest.session?.id && { sessionId: latest.session.id })
  }, { pin })
}
function show(state) { latest = state; draw() }
function usageTable(state) {
  const { columns, rows, note } = tokenTable(state)
  const section = el('section', null, 'token-usage')
  const table = el('table')
  table.setAttribute('aria-label', '当前会话 Token 用量')
  const header = table.createTHead().insertRow()
  for (const title of columns) {
    const th = el('th', title)
    th.scope = 'col'
    header.append(th)
  }
  const body = table.createTBody()
  for (const [label, now, sum] of rows) {
    const tr = body.insertRow()
    const th = el('th', label)
    th.scope = 'row'
    tr.append(th, el('td', numeric(now)), el('td', numeric(sum)))
  }
  section.append(table, el('small', note))
  return section
}
function draw() {
  const state = latest || {}
  historyOpen = main.querySelector('.turn-history details')?.open ?? historyOpen
  statusOpen = main.querySelector('.metrics-health')?.open ?? statusOpen
  const nextSignature = JSON.stringify([state.scope?.workspaceId, state.scope?.candidates, state.agentId, state.sessions, state.archives, state.scope?.mode, state.scope?.origin, state.scope?.recent, state.session?.id, archive])
  if (nextSignature !== signature) {
    signature = nextSignature; selection.replaceChildren()
    if (state.scope?.mode === 'manual') {
      selection.append(button('恢复自动跟随', async () => {
        const result = await host.plugin.request('auto', { workspaceId: state.scope.workspaceId })
        if (result.ok) { archive = undefined; resetFilter(); void refresh(false, true) }
      }))
    }
    if (state.scope?.mode === 'auto' && state.session?.id)
      selection.append(button('固定当前会话', () => readSelected(false, true, true)))
    if (state.scope?.candidates?.length) {
      selection.append(choices('监控会话', [{ id: '', title: '请选择' }, ...state.scope.candidates], state.agentId,
        value => { if (value) void select(value) }))
      const recent = state.scope.recent === 'done' ? '最近完成的会话' : '最近等待输入的会话'
      const match = state.scope.recent ? '自动显示' + recent : origins[state.scope.origin]
      selection.append(el('small', match ? match + '。手动选择会固定底栏读数。' : '手动选择会固定本工作区的底栏读数。'))
    }
    if (state.sessions?.length) selection.append(choices('终端对应的会话',
      [{ id: '', title: '请选择' }, ...state.sessions], '', value => { if (value) void select(state.agentId, value) }))
    if (state.archives?.length) selection.append(choices('已保存的会话', [{ id: '', title: '当前选择' },
      ...state.archives.map(r => ({ id: JSON.stringify([r.harness, r.id]), title: [r.harness, r.model, r.id, new Date(r.at).toLocaleString()].filter(Boolean).join(' · ') }))],
      archive ? JSON.stringify([archive.harness, archive.id]) : '', value => {
        const [harness, id] = value ? JSON.parse(value) : []
        archive = id ? { harness, id, workspaceId: state.scope.workspaceId } : undefined
        resetFilter()
        if (archive) void readSelected(false, true, true)
        else void refresh(false, true, { workspaceId: state.scope.workspaceId })
      }))
  }
  filters.hidden = !state.hasData || state.canFilter === false
  if (state.loading) { main.replaceChildren(el('p', '正在读取…', 'quiet')); return }
  if (state.error) {
    main.replaceChildren(el('p', state.error, 'bubble'))
    if (!state.scope) main.append(button('重新连接', () => refresh(false, true)))
    else if (state.agentId && !state.sessions) main.append(button('重新读取当前会话', () => readSelected()))
    return
  }
  if (state.external) {
    const nodes = [el('p', state.external + ' · ' + state.session.title, 'quiet source')]
    if (state.warning) nodes.push(el('p', state.warning, 'bubble'))
    const history = historyPanel(state, historyOpen, () => readSelected(true))
    if (state.note) nodes.push(el('p', state.note), ...history)
    else {
      const numbers = el('div', null, 'numbers')
      for (const [label, value] of [[state.hitLabel || '最近请求命中率', percent(state.summary.hit) + (state.hitNote ? '*' : '')],
        ...(Number.isFinite(state.sessionHit) ? [['会话累计命中率', percent(state.sessionHit)]] : []),
        [state.speedLabel, state.summary.speed ? '≈ ' + numeric(state.summary.speed.tps) : '—']]) {
        const item = el('div', label); item.append(el('strong', value)); numbers.append(item)
      }
      nodes.push(numbers, ...history, ...contextPanel(state), usageTable(state), ...timingPanel(state))
      if (state.hitNote) nodes.push(el('small', '* ' + state.hitNote))
      if (state.speedAt != null) nodes.push(el('small', '速度测量于 ' + new Date(state.speedAt).toLocaleString()))
    }
    nodes.push(button('刷新当前会话', () => readSelected()), diagnosticPanel(state, statusOpen))
    main.replaceChildren(...nodes)
    return
  }
  if (state.pendingSession) {
    main.replaceChildren(el('p', '等待首轮。Orca 提供会话编号后会自动读取。', 'quiet'))
    return
  }
  if (state.waiting) {
    const rows = (state.references || []).map(ref => [ref.model, (ref.includesWait ? '≈ ' : '') + numeric(ref.tps) + ' TPS' + (ref.includesWait ? '（含等待）' : '')])
    const nodes = [el('p', state.session?.title || 'OpenCode 终端', 'quiet'),
      el('p', '这条会话还没有本地快照。旧对话可以直接读取。新对话的缓存命中率待首轮有效计数。')]
    if (rows.length) nodes.push(el('h2', state.session?.selectedModel ? '上次同模型 TPS' : '同一工作区各模型上次 TPS'), definitions(rows))
    nodes.push(button(state.session ? '读取当前会话' : '选择终端对应的会话', () => readSelected()))
    main.replaceChildren(...nodes)
    return
  }
  if (!state.hasData) { main.replaceChildren(el('p', '等待会话。', 'quiet')); return }
  const selectNode = models.querySelector('select')
  const available = state.summary.models || []
  const modelKey = JSON.stringify(available)
  if (selectNode.dataset.models !== modelKey) {
    selectNode.dataset.models = modelKey
    selectNode.replaceChildren(...[{ id: '', title: '全部模型' }, ...available.map(id => ({ id, title: id }))].map(item => {
      const node = el('option', item.title); node.value = item.id; return node
    }))
    if (!available.includes(model)) model = ''
    selectNode.value = model
  }
  const result = state.filtered || state.summary
  const nodes = [el('p', [state.scope.name, state.session.title].filter(Boolean).join(' · '), 'quiet source')]
  if (state.persisted) nodes.push(el('small', '本地结算快照 · ' + new Date(state.at).toLocaleString()))
  if (state.warning) nodes.push(el('p', state.warning, 'bubble'))
  const numbers = el('div', null, 'numbers')
  const liveMatches = (!model || state.summary.latestModel === model) && since === -Infinity
  const live = liveMatches ? state.estimate : null
  const speed = live ?? result.speed?.tps
  const speedText = speed == null ? '—' : `${live != null || result.speed?.includesWait ? '≈ ' : ''}${numeric(speed)}`
  const narrowed = !!model || since !== -Infinity
  for (const [label, value] of [[narrowed ? '筛选命中率' : !state.complete || result.missing ? '已读命中率' : '会话累计命中率', percent(result.hit)],
    [live != null ? '生成中 TPS' : result.speed?.includesWait ? '步骤均速（含等待）' : result.previous ? '上轮生成 TPS' : '生成 TPS', speedText]]) {
    const item = el('div', label); item.append(el('strong', value)); numbers.append(item)
  }
  nodes.push(numbers, ...historyPanel(state, historyOpen, null, narrowed), ...contextPanel(state), usageTable(state), ...timingPanel(state, result))
  if (!model && state.references?.length) nodes.push(definitions(state.references.map(r =>
    ['上次同模型 · ' + r.model, numeric(r.tps) + ' TPS' + (r.includesWait ? '（含等待）' : '')])))
  if (!state.archived) nodes.push(button('刷新当前会话', () => readSelected()))
  if (!state.complete) {
    nodes.push(el('p', '当前统计仅涵盖已读取部分。', 'bubble'))
    if (!state.archived) nodes.push(button('读取更多历史（最多 4,000 条）', () => readSelected(true)))
  }
  if (result.missing) nodes.push(el('p', `${result.missing} 个已结束步骤未上报用量，未计入。`, 'quiet'))
  if (narrowed) nodes.push(el('h2', '筛选范围明细'))
  nodes.push(definitions([
    ['未缓存输入', numeric(result.totals.input)],
    ...(narrowed ? [['缓存读取', numeric(result.totals.read)]] : []),
    ['缓存写入', numeric(result.totals.write)], ['非推理输出', numeric(result.totals.output)],
    ['推理', numeric(result.totals.reasoning)], ['已知调用', numeric(result.counted)],
    [result.previous ? '上轮结算命中率' : '结算回合命中率', percent(result.turnHit)],
    ['最近调用命中率', percent(result.lastHit)],
    ['同模型命中率变化', Number.isFinite(result.hitChange) ? numeric(result.hitChange * 100) + ' 个百分点' : '—'],
    ...(result.timing?.ttft == null ? [['最近调用首字延迟', result.ttft == null ? '—' : numeric(result.ttft / 1000) + ' 秒']] : []),
    ['加权平均 TPS', numeric(result.average)]
  ]))
  if (result.recentRates.length) {
    const spark = el('div', null, 'spark'), max = Math.max(...result.recentRates)
    spark.setAttribute('role', 'img'); spark.setAttribute('aria-label', `最近 ${result.recentRates.length} 次调用 TPS：${result.recentRates.map(numeric).join('，')}`)
    for (const rate of result.recentRates) {
      const bar = el('span'); bar.style.height = (rate / max * 100) + '%'; bar.title = numeric(rate) + ' TPS'; spark.append(bar)
    }
    nodes.push(el('p', '最近调用速度', 'quiet'), spark)
  }
  nodes.push(el('p', '缓存率 = 缓存读取 ÷（未缓存输入 + 缓存读取 + 缓存写入）。≈ TPS 为估算值，生成中按字符折算，结束后按上报 Token 结算。', 'quiet'))
  nodes.push(el('small', '更新于 ' + new Date(state.at).toLocaleTimeString()), diagnosticPanel(state, statusOpen))
  main.replaceChildren(...nodes)
}
let timer, rosterTimer, active, epoch = 0, settling = 0, settlingId
function clear() {
  epoch++; clearTimeout(timer); clearTimeout(rosterTimer); rosterTimer = undefined; active?.abort(); active = undefined
}
async function refresh(fullHistory = false, localOnly = false, choice, options = {}) {
  clear()
  if (document.hidden) return
  const generation = epoch
  active = new AbortController()
  try {
    const next = await host.plugin.request('sample', { fullHistory, localOnly,
      ...options, ...(archive && { archive }), ...(choice && { choice }), filter: currentFilter() }, { signal: active.signal, timeoutMs: 120000 })
    if (generation !== epoch) return
    if (next.claimed) return refresh(false, true)
    if (next.busy || next.cancelled) {
      // Another panel may have selected a different session. A retry only reads.
      timer = setTimeout(() => refresh(fullHistory, localOnly), 300)
      return
    }
    show(next)
    if (next.session?.id !== settlingId || next.working || !next.running) settling = 0
    settlingId = next.session?.id
    if (next.working || next.running && settling++ < 2) timer = setTimeout(refresh, 2500)
    else if (next.error && !next.scope) timer = setTimeout(() => refresh(false, true), 30000)
  } catch {
    if (generation === epoch) {
      show({ error: '无法连接指标服务，稍后重试。' }); timer = setTimeout(() => refresh(false, true), 30000)
    }
  }
}
host.plugin.on('invalidated', event => {
  if (event.localOnly) { archive = undefined; resetFilter() }
  settling = 0; clear(); show({ loading: true })
  if (!document.hidden) timer = setTimeout(() => refresh(false, !!archive || event.localOnly), 80)
})
host.plugin.on('roster-changed', () => {
  if (document.hidden || rosterTimer) return
  const generation = epoch
  rosterTimer = setTimeout(async () => {
    rosterTimer = undefined
    try {
      const scope = await host.plugin.request('roster')
      if (generation !== epoch || !latest?.scope || latest.scope.workspaceId !== scope.workspaceId) return
      const current = scope.candidates.find(row => row.id === latest.agentId)
      const previous = latest.scope.candidates?.find(row => row.id === latest.agentId && latest.agentId)
      if (latest.agentId && (!current || current.state !== previous?.state)
          || !latest.agentId && !scope.mixed && scope.candidates.length === 1) {
        void refresh(false, true); return
      }
      show({ ...latest, scope })
    } catch { /* Next visible sample will read scope again. */ }
  }, 250)
})
// The worker holds one click intent across frame creation. A warm frame and a
// new frame use the same handshake, so the corresponding refresh happens once.
let opening = 0
async function openMonitor(initial = false) {
  if (document.hidden) return
  const at = opening
  let intent
  try { intent = await host.plugin.request('take-open') } catch { /* normal initial load can still retry */ }
  if (document.hidden) return
  if (intent?.refresh) {
    if (opening === intent.token) return
    opening = intent.token
    archive = undefined
    resetFilter()
    await refresh(false, false, undefined, { fromBar: true, token: intent.token, workspaceId: intent.workspaceId })
  } else if (initial && at === opening && !active) await refresh(false, true)
}
host.plugin.on('open-monitor', () => void openMonitor())
host.plugin.on('export-updated', event => {
  if (!document.hidden && latest?.scope?.workspaceId === event.workspaceId &&
      latest.session?.id === event.id && latest.scope.candidates.some(c => c.id === latest.agentId && c.harness === event.harness))
    void refresh(false, event.settled || !latest.working && !latest.running)
})
host.plugin.on('focus-changed', () => {
  if (document.hidden || latest?.scope?.mode === 'manual' || !latest || !active) return
  archive = undefined
  resetFilter()
  void refresh(false, true)
})
document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); else void openMonitor(true) })
window.addEventListener('pagehide', clear)
void openMonitor(true)
