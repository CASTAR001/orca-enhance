import { BlobReader, BlobWriter, ZipReader, ZipWriter } from '@zip.js/zip.js'

// Work only on the preview copy. Let the layout engine wrap text and tables at the
// requested paper size, before it measures any lines or allocates any pages.
function xml(bytes) {
  const format = bytes[0] === 255 || bytes[1] === 0 ? 'utf-16le' :
    bytes[0] === 254 || bytes[0] === 0 ? 'utf-16be' : 'utf-8'
  const doc = new DOMParser().parseFromString(new TextDecoder(format).decode(bytes), 'application/xml')
  if (doc.getElementsByTagName('parsererror').length) throw Error('Word XML 格式无效。')
  return doc
}

function paper(xmlBytes) {
  const doc = xml(xmlBytes)
  const ns = doc.documentElement.namespaceURI
  const body = doc.getElementsByTagNameNS(ns, 'body')[0]
  if (!body) throw Error('文件缺少 Word 正文。')
  function child(parent, name) {
    const found = [...parent.children].find(el => el.namespaceURI === ns && el.localName === name)
    if (found) return found
    return parent.appendChild(doc.createElementNS(ns, 'w:' + name))
  }
  child(body, 'sectPr')
  for (const section of body.getElementsByTagNameNS(ns, 'sectPr')) {
    const size = child(section, 'pgSz')
    const orientation = size.getAttributeNS(ns, 'orient')
    const width = Number(size.getAttributeNS(ns, 'w'))
    const height = Number(size.getAttributeNS(ns, 'h'))
    const landscape = orientation ? orientation === 'landscape' : height > 0 && width > height
    size.setAttributeNS(ns, 'w:w', landscape ? '16838' : '11906')
    size.setAttributeNS(ns, 'w:h', landscape ? '11906' : '16838')
  }
  return new Blob([new XMLSerializer().serializeToString(doc.documentElement)])
}

const MiB = 1024 * 1024
export async function a4Copy(bytes, signal) {
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > 50 * MiB) throw Error('仅支持 50 MiB 以内的 DOCX。')
  const opts = { useWebWorkers: false, useCompressionStream: true }
  const reader = new ZipReader(new BlobReader(new Blob([bytes])), opts)
  try {
    const entries = new Map()
    let total = 0, count = 0
    for await (const entry of reader.getEntriesGenerator()) {
      signal.throwIfAborted()
      if (++count > 2000) throw Error('文档条目过多。')
      if (entry.directory) continue
      const name = entry.filename.replace(/^\//, '').toLowerCase()
      if (entries.has(name) || entry.encrypted) throw Error('不支持加密或含重复部件的文档。')
      const chunks = []
      let size = 0
      const limit = /\.(xml|rels)$/i.test(name) ? 32 * MiB : 64 * MiB
      if (entry.uncompressedSize > Math.min(limit, 256 * MiB - total)) throw Error('文档解压后过大。')
      await entry.getData(new WritableStream({ write(chunk) {
        size += chunk.length
        total += chunk.length
        if (size > limit || total > 256 * MiB) throw Error('文档解压后过大。')
        chunks.push(chunk)
      } }), { signal, checkSignature: true })
      entries.set(name, { filename: entry.filename, blob: new Blob(chunks) })
    }
    const rels = entries.get('_rels/.rels')
    if (!rels) throw Error('文件缺少 Word 文档关系。')
    const main = [...xml(new Uint8Array(await rels.blob.arrayBuffer())).getElementsByTagNameNS('*', 'Relationship')]
      .find(rel => rel.getAttribute('Type')?.endsWith('/officeDocument') && rel.getAttribute('TargetMode') !== 'External')
    const part = entries.get((main?.getAttribute('Target') || '').replace(/^\/?(?:\.\/)?/, '').toLowerCase())
    if (!part) throw Error('文件缺少 Word 主文档。')
    part.blob = paper(new Uint8Array(await part.blob.arrayBuffer()))
    const writer = new ZipWriter(new BlobWriter(), { ...opts, level: 0 })
    for (const { filename, blob } of entries.values()) {
      signal.throwIfAborted()
      await writer.add(filename, new BlobReader(blob), { signal })
    }
    return await writer.close()
  } finally { await reader.close() }
}
