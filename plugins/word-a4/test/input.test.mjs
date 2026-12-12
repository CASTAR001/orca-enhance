import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ZipWriter, TextReader, Uint8ArrayWriter } from '@zip.js/zip.js'
import { a4Copy } from '../page-size.mjs'

async function archive() {
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, level: 0 })
  await zip.add('word/document.xml', new TextReader('<document/>'))
  const data = await zip.close()
  return data.slice().buffer
}
test('reject malformed input without changing the original bytes', async () => {
  const bytes = await archive()
  const before = bytes.slice(0)
  await assert.rejects(a4Copy(bytes, new AbortController().signal), /文档关系/)
  assert.deepEqual(bytes, before)
})
test('stop preview work on cancellation', async () => {
  const signal = AbortSignal.abort(new Error('closed'))
  await assert.rejects(a4Copy(await archive(), signal), /closed/)
})
