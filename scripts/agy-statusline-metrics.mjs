import { spawn } from 'node:child_process'
import { captureAgyStatusLine, readAgySnapshot } from '../lib/metrics-core/agy-statusline.mjs'

// statusLine.command: node <this-script> capture <private-dir> -- <original-executable> [args...]
// For an existing shell expression, pass the original shell and its command as explicit arguments.
const [action, store, ...args] = process.argv.slice(2)
if (action === 'read' && store && args.length === 2) {
  console.log(JSON.stringify(readAgySnapshot(store, args[0], args[1])))
} else if (action === 'capture' && store && args[0] === '--' && args[1]) {
  const began = Date.now()
  const renderer = spawn(args[1], args.slice(2), { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true })
  const finished = new Promise(resolve => {
    renderer.on('error', () => resolve(1))
    renderer.on('close', code => resolve(code ?? 1))
  })
  // A renderer can legitimately exit without consuming stdin.
  renderer.stdin.on('error', error => { if (error.code !== 'EPIPE') process.stderr.write('Status line input unavailable.\n') })
  let chunks = [], size = 0
  process.stdin.on('data', bytes => {
    size += bytes.length
    if (size <= 1024 * 1024) chunks.push(bytes)
    else chunks = []
  })
  process.stdin.pipe(renderer.stdin)
  process.stdin.on('end', () => {
    if (!chunks.length) return
    try { captureAgyStatusLine(store, JSON.parse(Buffer.concat(chunks)), began) }
    catch { /* A capture failure must not alter the user's status display or exit code. */ }
  })
  process.exitCode = await finished
} else {
  process.stderr.write('Usage: capture PRIVATE_DIR -- PROGRAM [ARGS...] | read PRIVATE_DIR WORKSPACE CONVERSATION_ID\n')
  process.exitCode = 2
}
