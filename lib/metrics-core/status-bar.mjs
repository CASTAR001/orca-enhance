import { sessionKey } from './identity.mjs'

const placeholder = '缓存 — · TPS —'
const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
const origins = { auto: '当前会话', inferred: '根据工作区推定', recent: '最近有活动的会话', manual: '手动固定' }

export function createMetricsBar(host) {
  let target, title, origin, harness, lastAt, lastTicket
  let desired, delivered, writes = Promise.resolve()
  let armed = false, last, feedbackText, feedbackTimer
  function display(text, detail, visible = true) {
    last = { text, detail, visible }
    const hint = armed ? '再点打开监控' : '点击刷新，再点打开监控'
    const tooltip = visible ? [detail.slice(0, 224), hint].filter(Boolean).join(' · ') : detail
    if (target && harness === 'antigravity' && origin === origins.recent) text = '最近活动 · ' + text
    if (visible && feedbackText) text = feedbackText + ' · ' + text
    const patch = { id: 'metrics', visible, icon: 'gauge', text, tooltip: tooltip.slice(0, 256) }
    desired = patch
    // A slow host write must finish before a newer selection can paint over it.
    writes = writes.then(async () => {
      if (desired !== patch) return
      if (delivered?.visible === visible && delivered.text === text && delivered.tooltip === patch.tooltip) return
      try { await host.call('statusBar.update', patch) }
      catch {
        if (desired !== patch) return
        await host.call('statusBar.update', patch)
      }
      delivered = patch
    }).catch(() => { delivered = undefined })
    return writes
  }
  function clear(available = false) {
    if (target || !available) { armed = false; resetFeedback() }
    target = undefined
    return display(placeholder, available ? '可在监控中选择会话' : '', available)
  }
  function matches(scope, id) { return !!id && target === sessionKey(scope, id) }
  function bind(scope, id, label, mode = 'manual') {
    const labelMode = origins[mode]
    if (matches(scope, id)) {
      if (origin === labelMode) return
      if ([origins.inferred, origins.recent].includes(origin) && (mode === 'inferred' || mode === 'recent')) {
        const detail = last.detail.startsWith(origin) ? labelMode + last.detail.slice(origin.length) : last.detail
        origin = labelMode
        return display(last.text, detail, last.visible)
      }
    }
    armed = false
    resetFeedback()
    origin = labelMode
    target = sessionKey(scope, id)
    harness = scope.harness
    title = label || id
    lastAt = -Infinity
    lastTicket = 0
    return display(placeholder, origin + ' · ' + title)
  }
  function update(scope, id, data, ticket = 0) {
    const at = data.readAt ?? data.at
    if (!matches(scope, id) || (at < lastAt && !(data.external && data.note))) return
    if (ticket ? ticket < lastTicket : lastTicket && at === lastAt) return
    lastAt = at
    if (ticket) lastTicket = ticket
    if (!data.persisted && data.session?.title && data.session.title !== id) title = data.session.title
    const speed = data.summary.speed
    const rate = data.estimate ?? speed?.tps
    const hit = data.summary.hit
    const approx = data.estimate != null || speed?.includesWait || speed?.approximate
    const text = (data.external ? data.external + ' · ' : '') + '缓存 ' + (Number.isFinite(hit) ? Number((hit * 100).toFixed(1)) + (data.hitNote ? '%*' : '%') : '—')
      + ' · TPS ' + (Number.isFinite(rate) ? (approx ? '≈ ' : '') + (rate >= 1e15 ? rate.toExponential(1) : format.format(rate)) : '—')
    const detail = [data.hitNote, data.external && (data.note || data.speedLabel), data.speedAt && new Date(data.speedAt).toLocaleTimeString(), data.complete === false && '部分历史', data.estimate != null ? '生成中估算' : speed?.includesWait && '含等待'].filter(Boolean)
    return display(text, [origin, title, ...detail].join(' · '))
  }
  function pending(label) {
    resetFeedback()
    target = undefined
    return display('缓存 待首轮 · TPS —', label)
  }
  function resetFeedback() {
    clearTimeout(feedbackTimer)
    feedbackText = undefined
  }
  function feedback(message, ms) {
    resetFeedback()
    if (!last?.visible) return
    feedbackText = message
    void display(last.text, last.detail, last.visible)
    if (ms) feedbackTimer = setTimeout(() => feedback(), ms)
  }
  function arm(value) {
    if (!value) resetFeedback()
    armed = value
    if (last) void display(last.text, last.detail, last.visible)
  }
  return { bind, clear, matches, update, pending, arm, feedback }
}
