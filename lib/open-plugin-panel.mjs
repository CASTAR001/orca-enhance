import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'

// Use the CLI shipped with this desktop and its local runtime.
export async function runDesktopCli(args, signal) {
  const win = process.platform === 'win32'
  const cli = win ? 'orca.exe' : 'orca'
  const candidates = [process.resourcesPath && join(process.resourcesPath, 'bin', cli),
    win ? join(dirname(process.execPath), 'resources', 'bin', cli) : join(dirname(process.execPath), '..', 'Resources', 'bin', cli)]
  const command = candidates.find(path => path && existsSync(path))
  if (!command || !process.env.ORCA_USER_DATA_PATH) return undefined
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  const { stdout } = await promisify(execFile)(command, [...args, '--environment', 'local'],
    { shell: false, windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024, env, signal })
  return stdout
}

export async function openPluginPanel(plugin, panel) {
  return await runDesktopCli(['plugin', 'open', plugin, '--panel', panel]) !== undefined
}
