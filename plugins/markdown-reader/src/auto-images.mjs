// Send context hints, a fingerprint, lengths and relative references, never the full document.
// Each render owns its requests. Never attach late results to a newer page.
export async function loadLocalImages({ host, plugin }, source, refs, fill, signal) {
  const options = { signal, timeoutMs: 5000 }
  const context = () => host.call('workspace.readContext', undefined, { signal })
  // Orca 1.4.309 omits workspaceId from the frame, even with workspace:read.
  // These fields may veto a switch. Only the worker can bind the actual ID.
  let active = await context()
  if (signal.aborted) return
  const text = source.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
  const bytes = new TextEncoder().encode(text)
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const digest = Array.from(hash, b => b.toString(16).padStart(2, '0')).join('')
  const lines = text.split('\n').length - 1
  const names = [], urls = []
  let budget = 48000
  for (const [name, ref] of refs) {
    budget -= new TextEncoder().encode(JSON.stringify(ref)).length + 1
    if (names.length === 40 || budget < 0) break
    names.push(name)
    urls.push(ref)
  }
  if (!names.length || signal.aborted) return
  const locate = () => plugin.request('images.locate', {
    displayName: active?.displayName ?? null, branch: active?.branch ?? null,
    digest, size: bytes.length, lines, refs: urls
  }, options)
  let match = await locate()
  if (match?.retry && !signal.aborted) {
    active = await context()
    if (!active || signal.aborted) return
    match = await locate()
  }
  if (!match?.token || !active) return
  for (const [index, name] of names.entries()) {
    const parts = []
    let offset = 0
    while (offset < 8 * 1024 * 1024 && !signal.aborted) {
      const part = await plugin.request('images.read', { token: match.token, index, offset }, options)
      if (signal.aborted || !part?.data) break
      const raw = atob(part.data)
      const bytes = new Uint8Array(raw.length)
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
      parts.push(bytes)
      if (part.done) {
        const now = await context()
        if (!now || now.displayName !== active.displayName || now.branch !== active.branch || signal.aborted) return
        fill(name, new Blob(parts, { type: part.type }))
        break
      }
      offset += bytes.length
    }
  }
}
