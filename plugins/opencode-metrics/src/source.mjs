import { shareReads } from '../../../lib/metrics-core/source.mjs'
import { createCollector } from './collector.mjs'
import { sessionKey } from '../../../lib/metrics-core/identity.mjs'

export function createSource({ clientFactory, locate, checkpoints }) {
  const share = shareReads()
  const collectors = new Map()
  return (scope, id, signal, fullHistory = false) => {
    const key = sessionKey(scope, id)
    const request = key + (fullHistory ? '/history' : '/latest')
    return share(request, signal, async shared => {
      const collect = collectors.get(key)?.collect || createCollector()
      collectors.delete(key)
      // Reuse only a completed collector. A cancelled read may still be unwinding.
      const client = clientFactory(await locate(scope.runtime), scope.directory)
      shared.throwIfAborted()
      const data = await collect(client, id, scope.directory, shared, {
        fullHistory, pageLimit: fullHistory ? 100 : 1, seed: checkpoints && (() => checkpoints.seed(scope, id))
      })
      shared.throwIfAborted()
      // A concurrent shallow refresh must not evict the longer, verified prefix.
      if (!collectors.get(key)?.complete || data.complete) collectors.set(key, { collect, complete: data.complete })
      if (collectors.size > 24) collectors.delete(collectors.keys().next().value)
      return data
    })
  }
}
