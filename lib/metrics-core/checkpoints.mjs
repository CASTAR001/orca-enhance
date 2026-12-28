import { createHash } from 'node:crypto'
import { directoryKey } from './identity.mjs'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

// Orca 1.4.287 allows 256 KiB per value and 5 MiB per plugin. Each of the
// sixteen buckets commits the session, follow-up marker and model references together.
const limit = 235 * 1024
function partition(scope) {
  const path = directoryKey(scope.directory)
  return createHash('sha256').update(JSON.stringify(['local', scope.runtime || '', scope.workspaceId, path, scope.harness])).digest('hex')
}
function fit(records) {
  while (records.length > 48) records.splice(records.findLastIndex(r => !r.pending), 1)
  // The host measures the JSON-encoded storage value, including string escaping.
  while (Buffer.byteLength(JSON.stringify(JSON.stringify(records))) > limit) {
    const old = records.findLast(r => r.rows)
    if (old) delete old.rows
    else records.splice(records.findLastIndex(r => !r.pending), 1)
  }
}
export function createCheckpoints(storage, { prefix, modelReferences }) {
  const buckets = new Map()
  let queue = Promise.resolve(), sequence = 0
  const committed = new Map()
  async function read(part) {
    const key = prefix + part[0]
    if (!buckets.has(key)) {
      const promise = Promise.resolve(storage.get(key)).then(raw => {
        const rows = raw == null ? [] : JSON.parse(raw)
        if (!Array.isArray(rows)) throw Error('无效的指标快照')
        return rows
      }).catch(err => { buckets.delete(key); throw err })
      buckets.set(key, promise)
    }
    return { key, rows: await buckets.get(key) }
  }
  function change(scope, id, fn) {
    const part = partition(scope)
    const job = queue.then(async () => {
      const { key, rows } = await read(part)
      const old = rows.find(row => row.part === part && row.id === id)
      const next = fn(old)
      if (!next) return
      const records = [{ ...next, part, id }, ...rows.filter(row => row !== old)].map(r => ({ ...r }))
      fit(records)
      await storage.set(key, JSON.stringify(records))
      buckets.set(key, Promise.resolve(records))
    })
    queue = job.catch(() => {})
    return job
  }
  async function lookup(scope, id) {
    await queue
    const part = partition(scope)
    const record = (await read(part)).rows.find(row => row.part === part && row.id === id)
    if (record?.summary && !record.summary.usage) {
      // Old snapshots used a different denominator for the most recent call.
      return { ...record, summary: { ...record.summary, lastHit: undefined, hitChange: undefined } }
    }
    return record
  }
  return {
    begin: () => ++sequence,
    lookup,
    async seed(scope, id) {
      const saved = await lookup(scope, id)
      if (saved?.rows) return { complete: saved.complete,
        rows: JSON.parse(inflateRawSync(Buffer.from(saved.rows, 'base64'), { maxOutputLength: 8 * 1024 * 1024 })) }
    },
    async list(scope) {
      await queue
      const part = partition(scope)
      return (await read(part)).rows.filter(r => r.part === part)
    },
    pending(scope, id) {
      return change(scope, id, old => old?.pending ? null : { ...old, pending: true })
    },
    settle(scope, id, data, ticket, signal) {
      if (data.running) return Promise.resolve()
      return change(scope, id, old => {
        if (signal?.aborted) return
        const identity = partition(scope) + ':' + id
        if ((committed.get(identity) || 0) > ticket) return
        // Observations replace the verified server suffix. Replayed events never add totals twice.
        const packed = JSON.stringify(data.rows)
        const fingerprint = createHash('sha256').update(String(data.complete)).update(packed).digest('base64')
        committed.delete(identity); committed.set(identity, ticket)
        if (committed.size > 768) committed.delete(committed.keys().next().value)
        if (!old?.pending && old?.fingerprint === fingerprint && old.summary?.usage &&
            Object.hasOwn(old.summary, 'lastUsage') && Array.isArray(old.summary.history)) return
        if (!data.complete && old?.complete && old.tail === data.rows.at(-1)?.id && !old.rows && !old.pending) return
        const rows = deflateRawSync(packed, { level: 1 }).toString('base64')
        const record = { at: old?.fingerprint === fingerprint ? old.at : data.at, complete: data.complete,
          tail: data.rows.at(-1)?.id, summary: data.summary, fingerprint, refs: modelReferences(data.rows, data.complete) }
        if (Buffer.byteLength(packed) <= 8 * 1024 * 1024 && rows.length < limit) record.rows = rows
        return record
      })
    }
  }
}
