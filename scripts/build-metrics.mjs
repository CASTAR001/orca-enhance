import { build } from 'esbuild'
import { mkdir, copyFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const source = join(root, 'plugins', 'opencode-metrics')
const output = join(root, 'packages', 'opencode-metrics')
const common = { absWorkingDir: root, bundle: true, format: 'esm', legalComments: 'eof' }
const node = { ...common, platform: 'node', target: 'node22' }
await mkdir(output, { recursive: true })
await Promise.all([
  build({ ...node, entryPoints: [join(source, 'src/worker.mjs')], outfile: join(output, 'worker.mjs') }),
  build({ ...common, platform: 'browser', target: 'chrome120',
    entryPoints: [join(source, 'src/panel.mjs')], outfile: join(output, 'panel.js') }),
  build({ ...node, entryPoints: ['scripts/codex-otlp-metrics.mjs', 'scripts/agy-statusline-metrics.mjs'],
    outdir: join(output, 'collectors'), outExtension: { '.js': '.mjs' } }),
  copyFile(join(source, 'orca-plugin.json'), join(output, 'orca-plugin.json')),
  copyFile(join(source, 'index.html'), join(output, 'index.html')),
  copyFile(join(root, 'lib/panel.css'), join(output, 'panel.css')),
  copyFile(join(root, 'session-metrics/LICENSE'), join(output, 'LICENSE')),
  copyFile(join(root, 'session-metrics/THIRD_PARTY_NOTICES.txt'), join(output, 'THIRD_PARTY_NOTICES.txt'))
])
