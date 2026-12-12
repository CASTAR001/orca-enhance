import { createServer } from 'node:http'
import { createCodexThreadMetrics } from './codex-otlp.mjs'

const bodyLimit = 2 * 1024 * 1024

export function createCodexMetricsReceiver(threadIds, onSample, options) {
  const metrics = createCodexThreadMetrics(typeof threadIds === 'string' ? threadIds.split(',') : threadIds, options)
  const outstanding = new Map()
  const server = createServer({ requestTimeout: 10000, headersTimeout: 10000 }, async (req, res) => {
    const reply = (status, body = '') => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(body)
    }
    if (req.headers.host !== '127.0.0.1:' + server.address()?.port || req.headers.origin) return reply(403)
    if (req.method !== 'POST' || req.url !== '/v1/logs') return reply(404)
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json' ||
        (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')) return reply(415)
    const chunks = []
    let size = 0
    try {
      for await (const chunk of req) {
        size += chunk.length
        if (size > bodyLimit) return reply(413)
        chunks.push(chunk)
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!Array.isArray(payload?.resourceLogs)) return reply(400)
      // A disk write can fail after the parser has already deduplicated the
      // request. Retry outstanding numeric receipts when the exporter resends.
      for (const sample of metrics.ingest(payload)) outstanding.set(sample.threadId, sample)
      try {
        for (const [id, sample] of outstanding) {
          onSample(sample)
          outstanding.delete(id)
        }
      } catch {
        while (outstanding.size > 128) outstanding.delete(outstanding.keys().next().value)
        return reply(503)
      }
      reply(200, '{}')
    } catch {
      if (!res.headersSent) reply(400)
    }
  })
  // Keep raw log batches in request-local memory and bound concurrent upload memory.
  server.maxConnections = 8
  return {
    listen(port = 0) {
      return new Promise((resolvePort, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          resolvePort('http://127.0.0.1:' + server.address().port + '/v1/logs')
        })
      })
    },
    close: () => new Promise(resolveClose => {
      server.close(resolveClose)
      server.closeAllConnections()
    }),
  }
}
