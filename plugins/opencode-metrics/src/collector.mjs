import { measurement, mergeHistory, summarize } from '../../../session-metrics/src/metrics.js'
import { generatedLength, streamingSpeed } from '../../../session-metrics/src/sampling.js'
import { BridgeError, verifySession } from '../../../lib/opencode.mjs'

const number = value => Number.isFinite(value) && value >= 0
export function project(message) {
  if (typeof message?.id !== 'string' || !message.id || message.id.length > 256 || !number(message.time?.created) || typeof message.type !== 'string')
    throw new BridgeError('protocol', 'OpenCode 消息结构已变化，暂停统计。')
  const t = message.tokens
  const usage = t && [t.input, t.output, t.reasoning, t.cache?.read, t.cache?.write].every(number)
  const row = measurement({ ...message, tokens: usage ? t : undefined })
  if (!number(row.first)) delete row.first
  if (!number(row.streamed)) delete row.streamed
  return row
}

export function createCollector() {
  let identity, verified, history = [], complete = false, lastMessage, toolLengths = new Map()
  return async function collect(client, id, directory, signal, { fullHistory = true, latestOnly = false, pageLimit = fullHistory ? 100 : 2, seed } = {}) {
    const key = directory + '\n' + id
    const session = identity === key ? verified : await verifySession(client, id, directory, signal)
    const base = identity === key ? { rows: history, complete } : await seed?.()
    const extend = fullHistory && !base?.complete
    const previous = !extend && base?.rows || []
    const existing = new Set(previous.map(row => row.id))
    const pages = [], cursors = new Set()
    let cursor, ended = false, overlap = false, newest
    for (let page = 0; page < pageLimit; page++) {
      const response = await client('get', `/api/session/${id}/message`, {
        limit: 40, ...(cursor ? { cursor } : { order: 'desc' })
      }, undefined, signal)
      if (!Array.isArray(response.data) || !response.cursor || !Object.hasOwn(response.cursor, 'next'))
        throw new BridgeError('protocol', 'OpenCode 分页结构已变化，暂停统计。')
      newest ??= response.data[0]
      const rows = response.data.map(project)
      pages.push(...rows)
      overlap = rows.some(row => existing.has(row.id))
      cursor = response.cursor.next
      ended = cursor == null
      // OpenCode 2.5 can return a next cursor even at the beginning of a
      // short chat. Confirm it once before treating the first turn as bounded.
      const confirmStart = latestOnly && page === 0 && rows.length > 0 && rows.length < 40 &&
        !(overlap && base?.complete) && rows.some(row => row.type === 'assistant' && row.ended)
      if (ended || (!confirmStart && (overlap || latestOnly))) break
      if (cursors.has(cursor)) throw new BridgeError('protocol', 'OpenCode 返回了重复的分页游标。')
      cursors.add(cursor)
    }
    signal?.throwIfAborted()
    const live = pages.reverse()
    overlap = overlap && existing.has(live[0]?.id)
    const merged = !ended && overlap ? mergeHistory(previous, live) : live
    const next = merged.slice(-4000)
    const all = merged.length <= 4000 && (ended || overlap && base?.complete === true)
    if (newest?.id !== lastMessage || identity !== key) toolLengths = new Map()
    lastMessage = newest?.id
    let estimate
    // A user row can arrive before its assistant. The end of a stream can
    // also precede final accounting. Neither should settle the prior turn.
    const running = !newest?.error && !newest?.retry && !['completed', 'failed', 'cancelled'].includes(newest?.status) &&
      (newest?.type === 'user' || newest?.type === 'assistant' && newest.time.completed == null)
    if (running && newest.type === 'assistant' && newest.time.streamed == null && Array.isArray(newest.content)) {
      const tail = newest.content.at(-1)
      if (tail?.type !== 'tool' || tail.state?.status === 'streaming') {
        const safe = newest.content.filter(part =>
          ['text', 'reasoning'].includes(part.type) && typeof part.text === 'string'
          || part.type === 'tool' && part.state && typeof part.state.input === 'string')
        const length = generatedLength(safe, toolLengths)
        estimate = streamingSpeed(length, newest.time.created, newest.time.firstToken, Date.now())
      }
    }
    const model = session.model
    const selectedModel = typeof model === 'string' && model.includes('/') ? model :
      model?.providerID && (model.id || model.modelID) ? model.providerID + '/' + (model.id || model.modelID) : undefined
    identity = key; verified = { title: session.title, model }; history = next; complete = all
    return {
      session: { id, title: session.title || id, selectedModel }, rows: next, complete: all, running,
      estimate: estimate ?? null, summary: summarize(next, { running, complete: all }), at: Date.now()
    }
  }
}
