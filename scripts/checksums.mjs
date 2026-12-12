import { createHash } from 'node:crypto'
import { readFile, readdir, lstat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const files = []
async function collect(path) {
  const stat = await lstat(join(root, path))
  if (stat.isFile()) files.push(path)
  else if (stat.isDirectory()) {
    for (const name of await readdir(join(root, path))) await collect(path + '/' + name)
  } else throw Error('Unexpected entry ' + path)
}
await collect('packages')
const lines = []
for (const path of files.sort()) {
  const bytes = await readFile(join(root, path))
  lines.push(createHash('sha256').update(bytes).digest('hex') + '  ' + path)
}
const list = join(root, 'SHA256SUMS')
const hashes = lines.join('\n') + '\n'
if (!files.length) throw Error('Missing packages')
if (process.argv[2] === '--write') await writeFile(list, hashes)
else if (await readFile(list, 'utf8') !== hashes) throw Error('Package hashes differ from SHA256SUMS')
console.log(files.length, 'package files checked')
