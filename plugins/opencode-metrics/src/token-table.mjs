const integer = n => Number.isSafeInteger(n) && n >= 0 ? n : null

function openCodeCounts(u) {
  if (!u) return
  const { input, read, write, output, reasoning } = u
  const add = (...values) => values.some(v => integer(v) === null)
    ? null : integer(values.reduce((a, b) => a + b, 0))
  return { input: add(input, read, write), cached: integer(read), output: add(output, reasoning) }
}

export function tokenTable(state) {
  const { summary } = state
  // Filtering the secondary breakdown must never rename a subtotal as the session total.
  const tokens = state.external ? state.tokens : {
    current: openCodeCounts(summary.lastUsage),
    total: summary.counted ? openCodeCounts(summary.totals) : null,
    partial: !state.complete || !!summary.missing,
    source: 'opencode'
  }
  const { current, total, partial, source } = tokens || {}
  const rows = [['输入', 'input'], ['缓存命中', 'cached'], ['输出', 'output']].map(([label, k]) =>
    [label, integer(current?.[k]), integer(total?.[k])])
  const notes = []
  if (source === 'statusLine') notes.push('按 AGY 状态行原值展示，输入是否含缓存未标明。')
  else notes.push('缓存命中已计入输入。')
  if (source === 'opencode') notes.push('输出含推理。')
  if (partial) notes.push('仅统计已读取且有用量的记录。')
  if (tokens?.lagging) notes.push('会话累计取自上次本地记录，可能尚未包含最近请求。')
  if (rows.some(row => row.includes(null))) notes.push('— 表示尚无可靠计数。')
  return { columns: ['Token', source === 'gemini' ? '最近回复' : '最近请求', partial ? '已读小计' : '会话累计'],
    rows, note: notes.join('') }
}
