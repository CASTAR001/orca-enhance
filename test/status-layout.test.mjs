import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

test('the session indicator stays clickable on the left with the same four permissions', () => {
  const manifest = JSON.parse(readFileSync(new URL('../plugins/opencode-metrics/orca-plugin.json', import.meta.url), 'utf8'))
  assert.equal(manifest.engines.orca, '>=1.4.300')
  assert.deepEqual(manifest.contributes.statusBarItems, [
    { id: 'metrics', command: 'metrics.click', alignment: 'left' }
  ])
  assert.ok(manifest.contributes.commands.some(command => command.id === 'metrics.click'))
  assert.deepEqual(manifest.capabilities, [
    { kind: 'workspace:read' }, { kind: 'agent:read' }, { kind: 'settings:own' }, { kind: 'storage:own' }
  ])
})
