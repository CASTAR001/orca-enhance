import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tokenTable } from '../plugins/opencode-metrics/src/token-table.mjs'
import { summarize } from '../session-metrics/src/metrics.js'

test('OpenCode shows the latest request and the whole session, including writes and reasoning exactly once', () => {
  const one = { type:'assistant', created:1, ended:true, model:'a', usage:{ input:10, read:30, write:20, output:12, reasoning:5 } }
  const two = { ...one, model:'b', usage:{ input:60, read:0, write:10, output:5, reasoning:1 } }
  const items = [one,two]
  const state = { summary:summarize(items), filtered:summarize(items,{model:'a'}), complete:true }
  assert.deepEqual(tokenTable(state).rows, [['输入',70,130],['缓存命中',0,30],['输出',6,23]])
  assert.equal(tokenTable({ ...state, complete:false }).columns[2], '已读小计')
  const incomplete = summarize([...items,{ ...two,usage:undefined }])
  const result = tokenTable({ ...state, summary:incomplete })
  assert.deepEqual(result.rows[0],['输入',null,130])
  assert.equal(result.columns[2],'已读小计')
})

test('the table distinguishes unavailable values, zero, and missing session totals', () => {
  const state = { external:'Codex', tokens:{current:{input:1000,cached:0,output:-10}} }
  assert.deepEqual(tokenTable(state).rows, [['输入',1000,null],['缓存命中',0,null],['输出',null,null]])
  assert.equal(tokenTable({ summary:summarize([]) }).rows[0][2],null)
})
