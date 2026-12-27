export const origins = { auto: '宿主选中', inferred: '根据工作区推定', recent: '最近有活动的会话', manual: '手动固定' }
export const watchers = { watching: '本地文件监听已连接', partial: '部分监听不可用', manual: '需手动刷新',
  events: '跟随状态事件', export: '等待用量导出', polling: '运行时定时读取', idle: '空闲时等待状态事件' }
export const rateText = hit => Number.isFinite(hit) ? Number((hit * 100).toFixed(1)) + '%' : '—'
export const clockText = at => Number.isFinite(at) && at > 0 ? new Date(at).toLocaleString() : '—'

// Keep click feedback independent of API latency and wall-clock polling times.
export function measurementKey(data) {
  const { summary, tokens } = data
  if (!data.at || !summary || data.note) return
  return JSON.stringify([data.external ? data.at : summary.measuredAt, summary.hit, summary.lastHit, data.sessionHit,
    data.estimate, summary.speed?.tps, data.speedAt, summary.totals, summary.counted, summary.missing,
    tokens?.current?.input, tokens?.current?.cached, tokens?.current?.output,
    data.context?.used, data.context?.limit, !!data.running, data.complete])
}

export function measurementDetails(data) {
  const { summary, external, tokens } = data
  const partial = !!(data.limited || data.complete === false || summary?.missing || tokens?.partial)
  const coverage = data.note ? '未取得读数' : data.limited ? '已达读取上限，可能遗漏记录' :
    tokens?.lagging ? '累计值待更新' : partial ? '部分记录' :
      external && !tokens?.total ? '只有单次数据' : '已读范围内完整'
  const source = data.sourceLabel || (external === 'AGY' ? (data.hitLabel ? 'AGY 本地记录' : 'AGY 状态行') :
    external || (data.persisted ? 'OpenCode 本地快照' : 'OpenCode API'))
  const at = !external && summary?.measuredAt > 0 ? summary.measuredAt : data.at
  return { partial, coverage, source, at, recent: external ? summary?.hit : summary?.lastHit,
    cumulative: external ? data.sessionHit : summary?.hit }
}
