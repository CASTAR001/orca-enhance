import { build } from 'esbuild'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const localImages = process.argv.includes('--local-images')
const output = join(root, '../../packages', localImages ? 'markdown-reader-local' : 'markdown-reader')
const manifest = JSON.parse(await readFile(join(root, 'orca-plugin.json'), 'utf8'))
const info = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
if (manifest.version !== info.version) throw new Error('Plugin and package versions differ')

const { outputFiles, metafile } = await build({
  absWorkingDir: root,
  entryPoints: ['src/reader.mjs'],
  outfile: join(output, 'reader.js'),
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'chrome120',
  define: { __LOCAL_IMAGES__: String(localImages) },
  minify: true,
  legalComments: 'eof',
  metafile: true,
  write: false
})

const dependencies = new Set()
for (const path of Object.keys(metafile.inputs)) {
  const parts = path.split('/')
  const marker = parts.lastIndexOf('node_modules')
  if (marker < 0) continue
  const depth = parts[marker + 1].startsWith('@') ? 3 : 2
  dependencies.add(parts.slice(0, marker + depth).join('/'))
}

const notices = []
for (const packageDir of [...dependencies].sort()) {
  const path = join(root, packageDir)
  const info = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'))
  const licenses = (await readdir(path)).filter(file => /^(licen[cs]e|copying)(?:[.-].+)?$/i.test(file)).sort()
  if (!licenses.length) throw new Error(`Missing license text for ${info.name}@${info.version}`)
  notices.push(`${info.name}@${info.version} (${info.license})`)
  for (const license of licenses) notices.push((await readFile(join(path, license), 'utf8')).trim())
}

await mkdir(dirname(outputFiles[0].path), { recursive: true })
await Promise.all([
  writeFile(outputFiles[0].path, outputFiles[0].contents),
  writeFile(join(output, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n') + '\n'),
  ...['index.html', 'reader.css', 'LICENSE'].map(path => copyFile(join(root, path), join(output, path)))
])
if (localImages) {
  manifest.execution = 'trusted-worker'
  manifest.capabilities.push({ kind: 'workspace:read' })
  manifest.main = 'image-worker.mjs'
  manifest.description = '增强阅读，自动匹配本机工作区中的 Markdown 文档并读取相对路径配图。'
  await copyFile(join(root, 'src', manifest.main), join(output, manifest.main))
}
await writeFile(join(output, 'orca-plugin.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(`Orca package built in ${output}`)
