import { spawnSync } from 'node:child_process'
import { readdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const folders = ['test', 'session-metrics/test', 'plugins/markdown-reader/test', 'plugins/word-a4/test']
const tests = folders.flatMap(folder => readdirSync(join(root, folder))
  .filter(name => /\.test\.m?js$/.test(name)).map(name => join(root, folder, name)))
const home = mkdtempSync(join(tmpdir(), 'orca-enhance-tests-'))
try {
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    CODEX_HOME: join(home, 'codex'), ORCA_USER_DATA_PATH: join(home, 'orca') }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...tests], { cwd: root, stdio: 'inherit', env })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(home, { recursive: true, force: true })
}
