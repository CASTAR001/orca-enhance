import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { isAbsolute, win32 } from 'node:path'

export class BridgeError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

export function sameDirectory(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  // Windows drive paths are case insensitive. POSIX paths retain their case.
  const windows = win32.isAbsolute(a) && /^[a-z]:[\\/]/i.test(a)
  const normalize = value => windows
    ? win32.normalize(value).replace(/[\\/]+$/, '').toLowerCase()
    : value.replace(/\/+$/, '') || '/'
  return normalize(a) === normalize(b)
}

const openCode = agent => agent === 'opencode' || agent === 'opencode2'
export function scopeFrom(context, workspaces, agents, supports = openCode) {
  const workspace = workspaces.find(row => row.id === context?.workspaceId)
  if (!workspace || !isAbsolute(workspace.path) && !win32.isAbsolute(workspace.path))
    return { eligible: false, reason: '请先选择本机工作区。', candidates: [] }
  if (workspace.hostId && workspace.hostId !== 'local')
    return { eligible: false, reason: '此版本仅读取本机工作区。', candidates: [] }
  const candidates = agents.filter(row => supports(row.agent)).map(row => ({
    id: row.sessionId || row.terminalId,
    harness: row.agent,
    sessionId: row.sessionId || null,
    terminalId: row.terminalId || null,
    title: row.title || row.task?.title || (openCode(row.agent) ? 'OpenCode' : row.agent),
    ...(supports !== openCode && Number.isFinite(row.stateStartedAt) && { stateStartedAt: row.stateStartedAt }),
    state: row.state
  })).filter(row => row.id)
  return {
    eligible: candidates.length > 0,
    reason: candidates.length ? '' : supports === openCode ? '当前工作区未发现 OpenCode 底层，已停止读取。' : '当前工作区没有支持的会话。',
    workspaceId: workspace.id, directory: workspace.path, name: context.displayName,
    ...(supports !== openCode && { otherWorking: agents.some(row => row.state === 'working' &&
      (!supports(row.agent) || !row.sessionId && !row.terminalId)) }),
    mixed: agents.some(row => row.agent && (!supports(row.agent) || (supports !== openCode && !row.sessionId && !row.terminalId))),
    candidates
  }
}

export async function readScope(host, signal, supports, makeScope = scopeFrom) {
  const call = (name, input) => host.call(name, input, { signal })
  const context = await call('workspace.readContext')
  if (!context?.workspaceId) return scopeFrom(null, [], [])
  const [workspaces, agents] = await Promise.all([
    call('workspace.list'), call('agents.list', { workspaceId: context.workspaceId })
  ])
  const current = await call('workspace.readContext')
  if (current?.workspaceId !== context.workspaceId)
    throw new BridgeError('changed', '工作区已切换，正在重新读取。')
  return makeScope(context, workspaces.workspaces, agents.agents, supports)
}

export function selectAgent(scope, selected, prompt = '请选择要读取的 OpenCode 会话。') {
  if (!scope.eligible) throw new BridgeError('inactive', scope.reason)
  const match = scope.candidates.find(row => row.id === selected)
  if (match) return match
  if (!selected && !scope.mixed && scope.candidates.length === 1) return scope.candidates[0]
  throw new BridgeError('selection', prompt)
}

export async function executable(setting = '', platform = process.platform) {
  if (setting) {
    if (!isAbsolute(setting) && !win32.isAbsolute(setting))
      throw new BridgeError('executable', '请填写 OpenCode 可执行文件的完整路径。')
    if (/\.(cmd|bat)$/i.test(setting))
      throw new BridgeError('executable', '请选择 opencode.exe，避免使用批处理启动器。')
    return setting
  }
  if (platform === 'darwin') {
    const bundled = '/Applications/OpenCode.app/Contents/Resources/opencode-cli'
    try { await access(bundled); return bundled } catch { /* PATH installation below. */ }
  }
  return platform === 'win32' ? 'opencode.exe' : 'opencode'
}

// Only session and message reads are required for metrics.
export function apiArguments(method, route, params = {}, input) {
  const allowed = method === 'get' && input === undefined && (
    route === '/api/session' || /^\/api\/session\/[\w-]{1,180}(?:\/message)?$/.test(route)
  )
  if (!allowed) throw new BridgeError('route', '此接口不在插件的读取范围内。')
  // In raw method/path mode the CLI does not apply OpenAPI --param options.
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value != null) query.set(key, String(value))
  const args = ['api', method, route + (query.size ? '?' + query : '')]
  return args
}

export function createClient(command, directory, run = execFile) {
  return (method, route, params = {}, input, signal) => new Promise((resolve, reject) => {
    const args = apiArguments(method, route, params, input)
    const env = { ...process.env }
    // Prevent inherited Electron/Node launch flags from changing CLI execution.
    delete env.NODE_OPTIONS; delete env.ELECTRON_RUN_AS_NODE; delete env.ORCA_CLI_COMMAND
    run(command, args, { cwd: directory, env, signal, timeout: 20_000, maxBuffer: 24 * 1024 * 1024,
      windowsHide: true, encoding: 'utf8', shell: false }, (error, stdout) => {
      if (signal?.aborted) return reject(signal.reason)
      if (error) return reject(new BridgeError('connection', '无法读取 OpenCode 2.4 API。请确认服务已运行及 CLI 路径正确。'))
      try { resolve(JSON.parse(stdout)) }
      catch { reject(new BridgeError('protocol', 'OpenCode 返回了无法识别的数据。')) }
    })
  })
}

export async function verifySession(client, id, directory, signal) {
  if (!id || typeof id !== 'string' || !/^[\w-]{1,180}$/.test(id))
    throw new BridgeError('session', '此 OpenCode 会话尚未提供可读取的 ID。')
  const { data } = await client('get', `/api/session/${id}`, {}, undefined, signal)
  if (data?.id !== id || !sameDirectory(data.location?.directory, directory))
    throw new BridgeError('session', 'OpenCode 会话不属于当前工作区，已停止读取。')
  return data
}

export function failure(error) {
  return { error: error instanceof BridgeError ? error.message : '读取未完成，请稍后重试。' }
}
