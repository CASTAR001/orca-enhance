// Opt-in diagnostic for up to 16 selected threads. Start before the next request.
// node scripts/codex-otlp-metrics.mjs THREAD_UUID[,THREAD_UUID...] [PORT]
// stderr prints the endpoint for an OTLP HTTP/JSON log exporter. stdout emits only metrics.
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { prepareExportStore } from '../lib/metrics-core/export-store.mjs'
import { captureCodexSnapshot } from '../lib/metrics-core/codex-otlp.mjs'

import { createCodexMetricsReceiver } from '../lib/metrics-core/codex-receiver.mjs'
export { createCodexMetricsReceiver } from '../lib/metrics-core/codex-receiver.mjs'

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const storeMode = args[0] === '--store'
  if (storeMode) args.shift()
  const [id, port = '0', ...extra] = args
  try {
    if ((storeMode && (!id || !isAbsolute(id))) || extra.length || !/^\d{1,5}$/.test(port) || Number(port) > 65535)
      throw new Error('Usage: codex-otlp-metrics.mjs (--store ABSOLUTE_DIRECTORY | THREAD_UUID[,THREAD_UUID...]) [PORT]')
    if (storeMode) prepareExportStore(id)
    const receiver = storeMode
      ? createCodexMetricsReceiver(null, sample => captureCodexSnapshot(id, sample), { allExported: true })
      : createCodexMetricsReceiver(id, sample => console.log(JSON.stringify(sample)))
    console.error(await receiver.listen(Number(port)))
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void receiver.close())
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
