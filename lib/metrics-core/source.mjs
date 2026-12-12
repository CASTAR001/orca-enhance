// Each caller owns its cancellation. A shared read stops when its last caller leaves.
export function shareReads() {
  const pending = new Map()
  return (key, signal, read) => {
    signal.throwIfAborted()
    let entry = pending.get(key)
    if (!entry || entry.control.signal.aborted) {
      const control = new AbortController()
      entry = { control, readers: 0 }
      pending.set(key, entry)
      entry.task = Promise.resolve().then(() => read(control.signal)).finally(() => {
        if (pending.get(key) === entry) pending.delete(key)
      })
    }
    entry.readers++
    return new Promise((resolve, reject) => {
      const abort = () => {
        release()
        if (!entry.readers) entry.control.abort()
        reject(signal.reason)
      }
      let live = true
      function release() {
        if (!live) return false
        live = false
        entry.readers--
        signal.removeEventListener('abort', abort)
        return true
      }
      signal.addEventListener('abort', abort, { once: true })
      entry.task.then(value => { if (release()) resolve(value) }, error => { if (release()) reject(error) })
    })
  }
}
