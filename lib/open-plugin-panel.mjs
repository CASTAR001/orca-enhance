import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute, posix, win32 } from 'node:path'
import { lstatSync } from 'node:fs'

// A trusted worker may be hosted by Electron or by the packaged Bun runtime.
// Only resolve the CLI inside that installation. Never consult PATH, the cwd
// or a CLI override (in particular, never jump from a lab to a daily instance).
export function desktopCliCandidates({ platform, resourcesPath, execPath }) {
  const win = platform === 'win32'
  const path = win ? win32 : posix
  const cli = win ? 'orca.exe' : 'orca'
  const roots = new Set()
  if (resourcesPath && path.isAbsolute(resourcesPath)) roots.add(resourcesPath)
  if (execPath && path.isAbsolute(execPath)) {
    const exe = path.normalize(execPath)
    const dir = path.dirname(exe)
    const runtime = path.join('runtime', 'bun-aot', win ? 'orca-runtime.exe' : 'orca-runtime')
    if (exe.endsWith(path.sep + runtime)) {
      const root = path.dirname(path.dirname(dir))
      if (path.basename(root).toLowerCase() === 'resources') roots.add(root)
    } else if (platform === 'darwin') {
      if (exe.endsWith('/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper'))
        roots.add(path.join(dir, '../../../..', 'Resources'))
      else if (exe.endsWith('/Contents/MacOS/Orca')) roots.add(path.join(dir, '../Resources'))
    } else if (/^orca(?:\.exe)?$/i.test(path.basename(exe))) {
      roots.add(path.join(dir, 'resources'))
    }
  }
  return [...roots].map(root => path.join(root, 'bin', cli))
}

// Use the CLI shipped with this desktop and its local runtime.
export async function runDesktopCli(args, signal) {
  if (!isAbsolute(process.env.ORCA_USER_DATA_PATH || '')) return undefined
  const command = desktopCliCandidates(process).find(path => {
    try { return lstatSync(path).isFile() } catch { return false }
  })
  if (!command) return undefined
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  delete env.ORCA_CLI_COMMAND
  const { stdout } = await promisify(execFile)(command, [...args, '--environment', 'local'],
    { shell: false, windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024, env, signal })
  return stdout
}

export async function openPluginPanel(plugin, panel) {
  return await runDesktopCli(['plugin', 'open', plugin, '--panel', panel]) !== undefined
}
