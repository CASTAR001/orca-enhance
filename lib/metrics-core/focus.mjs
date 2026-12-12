// A roster identifies candidates. Only an explicit host focus identifies a tab.
export function resolveFocus(context, scope, pin, previous, supports) {
  const rows = scope.candidates
  const match = target => rows.find(row => row.harness === target.harness &&
    (target.id ? row.sessionId === target.id || !row.sessionId && target.terminal && row.terminalId === target.terminal :
      target.terminal && row.terminalId === target.terminal))
  if (pin) {
    const row = match(pin)
    return { ...pin, title: row?.title || pin.id, mode: 'manual', working: row?.state === 'working' }
  }
  if (Object.hasOwn(context, 'activeAgent')) {
    const a = context.activeAgent
    if (a === null) return previous?.mode === 'auto' && match(previous) ? previous : undefined
    if (!supports(a?.agent) || !['chat', 'terminal'].includes(a.surface)) return
    const id = a.providerSessionId
    if (id != null && (typeof id !== 'string' || !/^[\w-]{1,180}$/.test(id))) return
    const target = { harness: a.agent, id: id || null, chat: a.orcaSessionId, terminal: a.terminalId, mode: 'auto' }
    const row = match(target)
    return { ...target, title: row?.title || id || '新对话', working: row?.state === 'working' }
  }
  if (scope.otherWorking) return
  let candidate = rows[0], mode = 'inferred'
  if (rows.length > 1) {
    const working = rows.filter(row => row.state === 'working')
    if (working.length) {
      if (working.length !== 1 || !working[0].sessionId) return
      candidate = working[0]
    } else {
      // Older hosts can report the last activity even when the tab is unknown.
      if (!rows.every(row => ['done', 'waiting', 'blocked'].includes(row.state) && row.stateStartedAt > 0)) return
      const latest = Math.max(...rows.map(row => row.stateStartedAt))
      const recent = rows.filter(row => row.stateStartedAt === latest)
      if (recent.length !== 1 || !recent[0].sessionId) return
      candidate = recent[0]
      mode = 'recent'
    }
  }
  if (!candidate) return
  return { harness: candidate.harness, id: candidate.sessionId, terminal: candidate.terminalId,
    title: candidate.title, working: candidate.state === 'working', mode,
    ...(mode === 'recent' && { recentState: candidate.state }) }
}
