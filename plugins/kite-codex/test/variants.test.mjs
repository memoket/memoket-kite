import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { importSource } from './source.mjs'

const { recognize } = await importSource('../../kite/hooks/fixtures/recognition/index.ts')
const { DEFAULT_POLICY } = await importSource('../../kite/hooks/fixtures/policy-data.ts')

const matrix = JSON.parse(await readFile(new URL('../../../governance/cases/variants.json', import.meta.url), 'utf8'))
const classes = text => recognize(text, DEFAULT_POLICY, false).classes

test('sensitive variants and developer notes match their recorded classes', t => {
  assert.equal(matrix.version, '0.1')
  const lines = []
  for (const { concept, class: wanted, forms } of matrix.concepts) {
    let met = 0
    for (const { text, classes: pinned } of forms) {
      const found = classes(text)
      assert.deepEqual(found, pinned, text)
      // A secret forces the entire note to be withheld, even if another class matches.
      if (found.includes(wanted) && (wanted === 'secret' || !found.includes('secret'))) met++
    }
    lines.push(`${concept} ${met}/${forms.length}`)
  }
  const shared = matrix.negatives.filter(({ text, classes: pinned }) => {
    const found = classes(text)
    assert.deepEqual(found, pinned, text)
    return found.length === 0
  }).length
  lines.push(`negatives shared ${shared}/${matrix.negatives.length}`)
  t.diagnostic(lines.join('; '))
})
