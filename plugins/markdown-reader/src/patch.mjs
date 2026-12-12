// Diff semantics adapted from code-block-enhancer/src/patch.cjs.
const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/
const rowKinds = { ' ': 'context', '+': 'add', '-': 'delete' }
const noNewline = '\\ No newline at end of file'
const gitMetadata = /^(?:index [\da-fA-F]+\.\.[\da-fA-F]+(?: [0-7]+)?|(?:old mode|new mode|new file mode|deleted file mode) [0-7]+|(?:dis)?similarity index \d+%|(?:rename|copy) (?:from|to) .+)$/

function patchRow(line, oldLine, newLine) {
  const kind = rowKinds[line[0]]
  if (kind) {
    return {
      kind, text: line.slice(1),
      oldLine: kind === 'add' ? undefined : oldLine,
      newLine: kind === 'delete' ? undefined : newLine
    }
  }
}

function readHunk(lines, start) {
  const header = hunkHeader.exec(lines[start])
  if (!header) return
  let oldLine = Number(header[1])
  let newLine = Number(header[3])
  let oldCount = Number(header[2] ?? 1)
  let newCount = Number(header[4] ?? 1)
  if (![oldLine + oldCount, newLine + newCount].every(Number.isSafeInteger) ||
    (!oldLine && oldCount) || (!newLine && newCount) || !(oldCount || newCount)) return

  const rows = []
  let index = start + 1
  while (oldCount || newCount) {
    if (index === lines.length) return
    const row = patchRow(lines[index++], oldLine, newLine)
    if (!row) return
    if (row.kind !== 'add') {
      if (!oldCount) return
      oldCount--
      oldLine++
    }
    if (row.kind !== 'delete') {
      if (!newCount) return
      newCount--
      newLine++
    }
    rows.push(row)
    if (lines[index] === noNewline) index++
  }
  return { rows, index }
}

export function parsePatch(source) {
  const lines = source.split(/\r\n|\n|\r/)
  if (lines.at(-1) === '') lines.pop()
  if (!lines.length) return

  if (!/^(?:@@|diff |---(?:\s|$)|\+\+\+(?:\s|$))/.test(lines[0])) {
    if (lines.some(line => /^(?:---|\+\+\+)(?:\s|$)/.test(line))) return
    const rows = lines.map(line => patchRow(line))
    if (rows.every(Boolean) && rows.some(row => row.kind !== 'context')) return { hunks: [rows], numbered: false }
    return
  }

  const hunks = []
  let index = 0
  let changed = false
  while (index < lines.length) {
    if (lines[index].startsWith('diff --git ')) {
      index++
      while (gitMetadata.test(lines[index])) index++
    }
    if (/^---\s+\S/.test(lines[index])) {
      if (!/^\+\+\+\s+\S/.test(lines[index + 1])) return
      index += 2
    }
    const result = readHunk(lines, index)
    if (!result) return
    if (result.rows.some(row => row.kind !== 'context')) changed = true
    hunks.push(result.rows)
    index = result.index
  }
  if (changed) return { hunks, numbered: true }
}
