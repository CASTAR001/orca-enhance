// Keep only measurement fields. Reading streamed content here would subscribe the panel to every text delta.
export function measurement(message) {
  const { id, type, time } = message
  const row = { id, type, created: time.created }
  if (type !== 'assistant' && type !== 'compaction') return row
  const { model, tokens } = message
  return {
    ...row,
    model: model?.providerID && (model.id || model.modelID) ? model.providerID + '/' + (model.id || model.modelID) : '?',
    usage: tokens && {
      input: tokens.input, read: tokens.cache.read, write: tokens.cache.write,
      output: tokens.output, reasoning: tokens.reasoning,
    },
    first: time.firstToken, streamed: time.streamed,
    ...(Number.isFinite(time.completed) && time.completed >= time.created && { completed: time.completed }),
    ended: time.completed != null || !!message.error || message.status === 'completed' || message.status === 'failed',
    failed: !!message.error || message.status === 'failed' || message.status === 'cancelled',
    ...(['tool-calls', 'unknown'].includes(message.finish) && { intermediate: true }),
    terminal: !!message.error || (!!message.finish && !['tool-calls', 'unknown'].includes(message.finish)),
  }
}

// The live store owns the entire suffix (including edits or a committed undo). Keep server sequence order.
export function mergeHistory(pages, live) {
  const rows = new Map()
  const first = live[0]?.id
  for (const row of pages) {
    if (row.id === first) break
    rows.set(row.id, row)
  }
  for (const row of live) rows.set(row.id, row)
  return [...rows.values()]
}

function generationRate(steps) {
  let elapsed = 0
  let generated = 0
  let includesWait = false
  for (const step of steps) {
    if (!step.ended || step.failed || !step.usage || step.streamed == null) return
    const duration = step.streamed - (step.first ?? step.created)
    if (!Number.isFinite(duration) || duration < 0) return
    includesWait ||= step.first == null
    elapsed += duration
    generated += step.usage.output + step.usage.reasoning
  }
  if (elapsed > 0 && generated > 0) return { tps: generated * 1000 / elapsed, includesWait }
}

// Include waits between tool calls only in the elapsed turn rate. The model
// rate requires a first-token and a stream-end clock for every generation.
function turnTiming(steps, speed) {
  if (!steps.length || !steps.every(s => s.ended && !s.failed && s.usage)) return
  const start = steps[0].created
  const end = steps.at(-1).completed ?? steps.at(-1).streamed
  const elapsed = end - start
  const tokens = steps.reduce((n, s) => n + s.usage.output + s.usage.reasoning, 0)
  const timing = {}
  if (speed && !speed.includesWait) timing.generation = speed.tps
  if (Number.isFinite(elapsed) && elapsed >= 500 && tokens > 0 &&
      steps.every(s => s.created >= start && s.created <= end && (s.streamed == null || s.streamed <= end))) {
    timing.turn = tokens * 1000 / elapsed
    timing.turnAt = end
  }
  const first = steps[0].first
  if (first != null && first >= start && first <= end) timing.ttft = first - start
  return timing
}

function recentTurn(rows, running, complete, onTurn) {
  const legacy = !rows.some(row => row.type === 'idle')
  let steps = []
  let last
  let bounded = complete
  let sawInput = false
  for (const row of rows) {
    if (row.type === 'idle' || (legacy && ['user', 'synthetic'].includes(row.type))) {
      if (steps.length) {
        last = { steps, bounded }
        if (bounded) onTurn?.(steps)
      }
      steps = []
      // In a partial legacy-looking page an earlier idle marker could still be missing.
      bounded = complete || row.type === 'idle'
      sawInput = false
    } else if (!sawInput && ['user', 'synthetic'].includes(row.type)) {
      steps = []
      sawInput = true
    } else if (row.type === 'assistant') {
      steps.push(row)
    }
  }
  const tail = steps.at(-1)
  if (tail?.ended && (!running || tail.terminal)) {
    if (bounded) onTurn?.(steps)
    return { steps, bounded, previous: false }
  }
  return last && { ...last, previous: running || !!tail }
}

export function modelReferences(rows, complete) {
  const byModel = new Map()
  recentTurn(rows, false, complete, steps => {
    const model = steps[0].model
    if (!model || model === '?' || !steps.every(s => s.ended && !s.failed && s.model === model)) return
    const speed = generationRate(steps)
    if (speed) byModel.set(model, { model, ...speed, at: steps.at(-1).streamed, turnEnd: steps.at(-1).id })
  })
  return [...byModel.values()].sort((a, b) => b.at - a.at).slice(0, 24)
}

export function summarize(rows, { model = '', since = -Infinity, until = Infinity, running = false, complete = true } = {}) {
  const totals = { input: 0, read: 0, write: 0, output: 0, reasoning: 0 }
  const models = new Set()
  let latestModel, lastUsage, measuredAt
  let missing = 0
  let compactionTokens = 0
  let counted = 0
  let lastHit, lastCallModel, hitChange, ttft
  let generated = 0, elapsed = 0
  const recentRates = []
  const included = row => (!model || model === row.model) && row.created >= since && row.created < until
  // Only whole, bounded turns qualify. Keep the last step as a temporary
  // key so cumulative hits can be sampled in server order, including compaction.
  const history = new Map()
  const turn = recentTurn(rows, running, complete, steps => {
    const end = steps.at(-1)
    const at = end.completed ?? end.streamed
    if (end.intermediate || !Number.isFinite(at) || at < end.created ||
        !steps.every(s => s.ended && !s.failed && s.usage && included(s))) return
    const timing = turnTiming(steps, generationRate(steps))
    const read = steps.reduce((n,s) => n + s.usage.read, 0)
    const input = steps.reduce((n,s) => n + s.usage.input + s.usage.read + s.usage.write, 0)
    // Time, final request hit, cumulative hit, elapsed TPS, generation TPS, whole-turn hit.
    history.set(end, [at, null, null, timing.turn ?? null, timing.generation ?? null, input ? read / input : null])
    if (history.size > 32) history.delete(history.keys().next().value)
  })
  for (const row of rows) {
    if (row.type !== 'assistant' && row.type !== 'compaction') continue
    models.add(row.model)
    if (row.type === 'assistant') latestModel = row.model
    if (!included(row)) continue
    if (row.type === 'assistant' && (row.ended || row.usage)) {
      lastUsage = row.usage ?? null
      measuredAt = row.completed ?? row.streamed ?? row.created
    }
    if (row.type === 'assistant' && row.first >= row.created) ttft = row.first - row.created
    if (!row.usage) {
      if (row.ended) missing++
      continue
    }
    counted++
    if (row.type === 'assistant') {
      const denominator = row.usage.input + row.usage.read + row.usage.write
      const next = denominator > 0 ? row.usage.read / denominator : undefined
      hitChange = lastCallModel === row.model && lastHit != null && next != null ? next - lastHit : undefined
      lastHit = next
      lastCallModel = row.model
      const duration = row.streamed - (row.first ?? row.created)
      const tokens = row.usage.output + row.usage.reasoning
      if (row.ended && duration >= 500 && tokens > 0) {
        generated += tokens
        elapsed += duration
        if (recentRates.length === 12) recentRates.shift()
        recentRates.push(tokens * 1000 / duration)
      }
    }
    for (const field of Object.keys(totals)) {
      totals[field] += row.usage[field]
      if (row.type === 'compaction') compactionTokens += row.usage[field]
    }
    const entry = history.get(row)
    if (entry) {
      entry[1] = lastHit ?? null
      const input = totals.input + totals.read + totals.write
      entry[2] = input ? totals.read / input : null
    }
  }
  const inputTotal = totals.input + totals.read + totals.write
  const settled = turn?.bounded && turn.steps.every(included) ? turn.steps : []
  const speed = settled.length ? generationRate(settled) : undefined
  let turnHit
  if (settled.length && settled.every(step => step.ended && step.usage)) {
    const read = settled.reduce((sum, step) => sum + step.usage.read, 0)
    const total = settled.reduce((sum, step) => sum + step.usage.input + step.usage.read + step.usage.write, 0)
    if (total > 0) turnHit = read / total
  }
  const usage = { uncachedInput: totals.input, cacheRead: totals.read, cacheWrite: totals.write,
    totalInput: inputTotal, output: totals.output, reasoning: totals.reasoning }
  return { totals, usage, lastUsage: lastUsage ?? null, inputTotal, hit: inputTotal ? totals.read / inputTotal : undefined, missing, counted,
    compactionTokens, models: [...models].sort(), latestModel, speed, turnHit, previous: !!turn?.previous,
    measuredAt, timing: turnTiming(settled, speed), history: [...history.values()].reverse(),
    lastHit, hitChange, ttft, average: elapsed ? generated * 1000 / elapsed : undefined, recentRates }
}
