import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { copyFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
const src = import.meta.dirname
const out = fileURLToPath(new URL('../../packages/word-a4/', import.meta.url))
await mkdir(out, { recursive: true })
await build({ entryPoints: [join(src, 'viewer.mjs')], bundle: true, format: 'esm', outfile: join(out, 'viewer.js'),
  minify: true, target: 'chrome120', legalComments: 'eof' })
for (const [from, to] of [['index.html','index.html'], ['../../LICENSE','LICENSE'], ['orca-plugin.json','orca-plugin.json'],
  ['node_modules/ooxml-pages/LICENSE','LICENSE-ooxml-pages'], ['node_modules/@zip.js/zip.js/LICENSE','LICENSE-zip.js']])
  await copyFile(join(src, from), join(out, to))
