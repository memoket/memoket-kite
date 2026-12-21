import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { importSource } from './source.mjs'

const { recognize } = await importSource('../../kite/hooks/fixtures/recognition/index.ts')
const { DEFAULT_POLICY } = await importSource('../../kite/hooks/fixtures/policy-data.ts')

function expand(text, id) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let index = 0
  return text.replace(/\{\{key:([a-z_]+)\}\}/g, (_, format) => {
    assert.ok(['generic', 'npm'].includes(format), format)
    let seed = id + '#' + index++
    let body = ''
    while (body.length < 40) {
      seed = createHash('sha256').update(seed).digest()
      for (const byte of seed) body += alphabet[byte % alphabet.length]
    }
    return format === 'npm' ? 'npm_' + body.slice(0, 36) : body.slice(0, 40)
  })
}

test('shared note classes and matched words agree with the governance cases', async () => {
  const path = new URL('../../../governance/cases/recognition.json', import.meta.url)
  const { cases } = JSON.parse(await readFile(path, 'utf8'))
  const notes = cases.filter(row => row.mode === 'note')
  assert.ok(notes.length)
  for (const { id, text, expect, talk } of notes) {
    const found = recognize(expand(text, id), DEFAULT_POLICY, talk)
    assert.deepEqual(found.classes, expect.classes.sort(), id)
    for (const words of Object.values(expect.matched)) words.sort()
    assert.deepEqual(found.matched, expect.matched, id)
  }
})

test('handoff labels accept only complete valid policy overrides', async () => {
  const { policyClasses, displayClasses } = await importSource('../../kite/hooks/labels.ts')
  const path = new URL('../../../governance/cases/policies.json', import.meta.url)
  const { cases } = JSON.parse(await readFile(path, 'utf8'))
  assert.ok(cases.length)
  for (const { id, policy, expect } of cases) {
    assert.equal(policyClasses(policy) !== undefined, expect.valid, id)
    if (!expect.valid) assert.deepEqual(displayClasses(policy), displayClasses({}), id)
  }
})
