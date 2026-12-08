import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { artifacts } from '../build.mjs'

test('the shipped plugin matches a fresh build', async () => {
  const files = await artifacts()
  const dist = new URL('../dist/', import.meta.url)
  const entries = await readdir(dist, { withFileTypes: true })
  assert.deepEqual(entries.map(entry => entry.name).sort(), [...files.keys()].sort())
  for (const entry of entries) {
    assert.ok(entry.isFile(), entry.name + ' must be a regular file in the plugin.')
    const shipped = await readFile(new URL(entry.name, dist))
    assert.ok(shipped.equals(Buffer.from(files.get(entry.name))), entry.name + ' differs from its source. Run npm run build.')
  }
})
