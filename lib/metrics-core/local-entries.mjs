import { lstatSync, realpathSync, watch } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { directoryKey } from './identity.mjs'

const canonical = p => directoryKey(realpathSync(p))
export const insideHome = (p, home) => directoryKey(join(canonical(home), relative(home, p))) === canonical(p)

// Watch the exact entry, or its next missing directory before its first publication.
export function watchLocalEntries(files, home, onChange) {
  const handles = new Map()
  let timer, closed = false, expected = 0
  function attach() {
    const wanted = new Map()
    // A Codex revert may redirect the current thread to a different day's file.
    const entries = typeof files === 'function' ? files(schedule) : files
    for (const file of entries) {
      try {
        const stat = lstatSync(file)
        if (stat.isFile() && insideHome(file, home)) wanted.set(file, { stat })
      } catch { /* Wait for the first publication. */ }
      // Keep the parent watch through file creation and replacement. A watch
      // on the old inode alone can miss an atomic rewrite on macOS.
      let dir = dirname(file), child = basename(file)
      while (true) {
        try {
          const stat = lstatSync(dir)
          if (stat.isDirectory() && insideHome(dir, home)) {
            if (!wanted.has(dir)) wanted.set(dir, { stat, names: new Set() })
            wanted.get(dir).names.add(child)
          }
          break
        } catch { /* Find the nearest existing parent within the chosen home. */ }
        if (dir === home || dir === dirname(dir)) break
        child = basename(dir)
        dir = dirname(dir)
      }
    }
    expected = wanted.size
    for (const [path, entry] of handles) {
      const next = wanted.get(path)
      if (!next || entry.stat.dev !== next.stat.dev || entry.stat.ino !== next.stat.ino) {
        entry.handle.close()
        handles.delete(path)
      }
    }
    for (const [path, target] of wanted) {
      const existing = handles.get(path)
      if (existing) { existing.names = target.names; continue }
      try {
        const handle = watch(path, { persistent: false }, (_, name) => {
          if (!target.names || !name || target.names.has(name)) schedule()
        })
        target.handle = handle
        handles.set(path, target)
        handle.on('error', () => {
          if (handles.get(path) !== target) return
          handle.close()
          handles.delete(path)
          schedule()
        })
      } catch { /* Manual refresh still reads the exact file. */ }
    }
  }
  function schedule() {
    if (timer || closed) return
    timer = setTimeout(() => { timer = undefined; attach(); onChange() }, 750)
  }
  attach()
  if (handles.size) schedule()
  const stop = () => { closed = true; clearTimeout(timer); for (const { handle } of handles.values()) handle.close() }
  stop.status = () => closed || !handles.size ? 'manual' : handles.size < expected ? 'partial' : 'watching'
  return stop
}
