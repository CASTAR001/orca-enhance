import { createHash } from 'node:crypto'

const key = 'metrics.codex.completed.v1'
const maximum = 32
const integer = n => Number.isSafeInteger(n) && n >= 0
const validCounts = row => row && integer(row.input) && row.input > 0 && integer(row.cached) &&
  row.cached <= row.input && (row.output === null || integer(row.output))
const fields = (value, keys) => value && Object.keys(value).every(k => keys.includes(k))
const counts = row => validCounts(row) && fields(row, ['input','cached','output'])
const ratio = row => row ? row.cached / row.input : null
export const historyLimit = 32
const hit = n => Number.isFinite(n) && n >= 0 && n <= 1

// Newest first. Store only completion time, final request hit, cumulative hit
// and turn-average TPS. A missing speed must not borrow a previous timer.
function validHistory(rows, record, cursor) {
  return integer(cursor) && cursor <= record.offset && Array.isArray(rows) &&
    rows.length > 0 && rows.length <= historyLimit && rows[0]?.[0] === record.at &&
    rows.every((row, i) => Array.isArray(row) && row.length === 4 &&
      integer(row[0]) && row[0] > 0 && (!i || row[0] < rows[i - 1][0]) &&
      hit(row[1]) && (row[2] === null || hit(row[2])) &&
      (row[3] === null || Number.isFinite(row[3]) && row[3] > 0))
}

// Accept only the numeric projection produced by a matched, finished turn.
// Disk cache contents never supply paths, session identities, prompts or commands.
function valid(record) {
  if (!fields(record, ['offset','boundary','at','usage','finished','total','context','size','mtime'])) return false
  const { offset, boundary, at, usage, finished, total, context, size, mtime } = record
  if (![offset, boundary, at, total, size].every(integer) || !offset || offset >= boundary || boundary > size ||
      !Number.isFinite(mtime)) return false
  if (!fields(usage, ['observedAt','lastRequestHit','sessionHit','current','total']) ||
      !integer(usage.observedAt) || !counts(usage.current) || (usage.total !== null && !counts(usage.total)) ||
      usage.lastRequestHit !== ratio(usage.current) || usage.sessionHit !== ratio(usage.total)) return false
  if (context !== undefined && !(fields(context, ['used','limit','at']) && integer(context.used) &&
      integer(context.limit) && context.limit > 0 && integer(context.at))) return false
  return fields(finished, ['tps','tpsStartedAt','tpsObservedAt','tpsBasis','ttft']) &&
    finished.tpsBasis === 'turn-average' && finished.tpsObservedAt === at &&
    Number.isFinite(finished.tpsStartedAt) && finished.tpsStartedAt < at &&
    Number.isFinite(finished.tps) && finished.tps > 0 && (finished.ttft === undefined || integer(finished.ttft))
}

export function snapshotKey(path, directory, stat) {
  return createHash('sha256').update(JSON.stringify([path, directory, stat.dev, stat.ino, stat.birthtimeMs])).digest('hex')
}

// A small ring inside the existing plugin quota. No writes on token deltas,
// unchanged file notifications or refresh clicks. Reads still check the index.
export function createCodexSnapshots(storage) {
  const entries = new Map()
  let writing, dirty = false, failed = false, loaded = false
  const ready = Promise.resolve().then(() => storage.get(key)).then(raw => {
    loaded = true
    if (!raw) return
    const rows = JSON.parse(raw)
    if (!Array.isArray(rows)) throw Error('invalid snapshot')
    for (const row of rows.slice(-maximum)) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || !/^[a-f0-9]{64}$/.test(row[0]) || !valid(row[1])) continue
      // Older installations stored only the first two columns.
      const [, record, history, cursor] = row
      entries.set(row[0], validHistory(history, record, cursor) ? [record, history, cursor] : [record])
    }
  }).catch(() => { failed = true })
  async function flush() {
    while (dirty) {
      dirty = false
      try { await storage.set(key, JSON.stringify(Array.from(entries, ([id, data]) => [id, ...data]))); failed = false }
      catch { failed = true }
    }
    writing = undefined
  }
  return {
    ready,
    failed: () => failed,
    settled: () => writing,
    get: id => entries.get(id),
    save(id, checkpoint, stat, history, cursor) {
      const record = { ...checkpoint, size: stat.size, mtime: stat.mtimeMs }
      if (!loaded || !valid(record) || !validHistory(history, record, cursor)) return
      const [old, rows, position] = entries.get(id) || []
      if (old?.at === record.at && old.boundary === record.boundary && old.offset === record.offset &&
          cursor === position && JSON.stringify(rows) === JSON.stringify(history) &&
          JSON.stringify(old.usage) === JSON.stringify(record.usage) &&
          JSON.stringify(old.finished) === JSON.stringify(record.finished) &&
          JSON.stringify(old.context) === JSON.stringify(record.context)) return
      entries.delete(id)
      entries.set(id, [record, history, cursor])
      if (entries.size > maximum) entries.delete(entries.keys().next().value)
      dirty = true
      writing ??= Promise.resolve().then(flush)
    }
  }
}
