import { element as el, button, definitions, numeric, percent } from '../../../lib/panel.mjs'
import { clockText, measurementDetails, origins, watchers } from '../../../lib/metrics-core/reading.mjs'

const milliseconds = ms => ms < 1000 ? numeric(ms) + ' 毫秒' : numeric(ms / 1000) + ' 秒'

export function contextPanel(state) {
  const { used, limit } = state.context || {}
  if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit <= 0) return []
  const section = el('section', null, 'context-use')
  const heading = el('div', null, 'row spread')
  heading.append(el('h2', '上下文'), el('strong', percent(used / limit)))
  const progress = el('progress')
  progress.max = limit
  progress.value = Math.min(used, limit)
  progress.setAttribute('aria-label', '最近一次上报的上下文占用')
  const note = '已用 ' + numeric(used) + ' / ' + numeric(limit) + ' · ' +
    (used > limit ? '超出 ' + numeric(used - limit) : '剩余 ' + numeric(limit - used))
  progress.setAttribute('aria-valuetext', note)
  section.append(heading, progress, el('small', note))
  return [section]
}

export function timingPanel(state, result = state.summary) {
  const timing = state.timing || result?.timing
  if (state.external === 'AGY') return []
  const rows = []
  const previous = result?.previous ? '上轮' : ''
  // The primary number already covers the generation or the elapsed turn.
  // Show the complementary timing only when it is independently measurable.
  if (Number.isFinite(timing?.generation) && state.estimate != null)
    rows.push([previous + '生成速度', numeric(timing.generation) + ' TPS'])
  if (Number.isFinite(timing?.turn) && (!state.external || result.speed?.tps !== timing.turn || timing.generation != null))
    rows.push([previous + '回合平均（含等待）', '≈ ' + numeric(timing.turn) + ' TPS'])
  if (Number.isFinite(timing?.ttft))
    rows.push([previous + '首字延迟', milliseconds(timing.ttft)])
  if (!rows.length) return []
  const section = el('section', null, 'timing')
  section.append(definitions(rows))
  return [section]
}

export function diagnosticPanel(state, open) {
  const details = el('details', null, 'metrics-health')
  details.open = open
  const { source, coverage, at } = measurementDetails(state)
  const { origin, watch, stale, snapshotError } = state.scope || {}
  const rows = [
    ['数据来源', source],
    ['会话匹配', origins[origin] || '待确认'],
    ['自动更新', watchers[watch] || '待确认'],
    ['最近采样', clockText(at)],
    ['数据完整性', coverage]
  ]
  if (state.restored) rows.push(['本地快照', '已核实并恢复'])
  if (snapshotError) rows.push(['快照存取', '暂不可用'])
  if (stale || state.warning && state.persisted) rows.push(['上次刷新', '读取失败，保留旧值'])
  if (!state.context && state.external !== 'AGY') rows.push(['上下文', '未取得可靠的窗口和用量'])
  if (state.external === 'Codex' && !state.timing?.generation)
    rows.push(['生成速度', '缺少独立的生成区间'])
  if (state.speedAt && state.speedAt !== at) rows.push(['速度采样', clockText(state.speedAt)])
  details.append(el('summary', '指标状态'), definitions(rows))
  return details
}

export function historyPanel(state, open, loadOlder, narrowed = false) {
  const opencode = !state.external
  const result = state.filtered || state.summary
  const rows = (opencode ? result.history : state.history) || []
  const partial = opencode && (!state.complete || result.missing)
  if ((!opencode && state.external !== 'Codex') || (!rows.length && !state.moreHistory)) return []
  const section = el('section', null, 'turn-history')
  section.append(el('h2', narrowed ? '筛选内的完整回合' : '已完成回合'))
  function table(entries) {
    const table = el('table')
    const header = table.createTHead().insertRow()
    for (const label of ['结束时间', '末次', partial ? '已读' : '累计', '≈ TPS']) header.append(el('th', label))
    const body = table.createTBody()
    for (const [at, hit, total, tps, generation, turnHit] of entries) {
      const row = body.insertRow()
      const time = new Date(at)
      const pad = n => String(n).padStart(2, '0')
      const date = el('th', pad(time.getMonth() + 1) + '-' + pad(time.getDate()))
      date.scope = 'row'
      date.title = time.toLocaleString()
      date.append(el('br'), pad(time.getHours()) + ':' + pad(time.getMinutes()))
      row.append(date, el('td', percent(hit)), el('td', percent(total)), el('td', numeric(tps)))
      if (opencode) {
        const extra = body.insertRow().insertCell()
        extra.colSpan = 4
        extra.textContent = '整轮命中 ' + percent(turnHit) + ' · 生成 ' + numeric(generation) + ' TPS'
      }
    }
    return table
  }
  if (rows.length) {
    const total = partial ? '已读只统计已取得的用量' : '累计截至该轮'
    section.append(table(rows.slice(0, 1)), el('small', '末次为最后一次请求命中率，' + total + '。平均 TPS 含等待。'))
  }
  if (rows.length > 1 || state.moreHistory) {
    const details = el('details')
    details.open = open
    details.append(el('summary', rows.length > 1 ? '更早的 ' + (rows.length - 1) + ' 轮' : '查找更早回合'))
    if (rows.length > 1) details.append(table(rows.slice(1)))
    if (state.moreHistory) details.append(button('补读更早回合', loadOlder))
    details.append(el('small', '最多保留 32 轮。只列能核实的回合，记录可能不连续。'))
    section.append(details)
  }
  return [section]
}
