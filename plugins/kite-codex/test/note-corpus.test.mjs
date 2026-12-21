import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { importSource } from './source.mjs'

const { recognize } = await importSource('../../kite/hooks/fixtures/recognition/index.ts')
const { DEFAULT_POLICY } = await importSource('../../kite/hooks/fixtures/policy-data.ts')

const corpus = new URL('../../../tests/governance/fixtures/note-corpus.json', import.meta.url)
const { notes } = JSON.parse(await readFile(corpus, 'utf8'))
const noteClasses = text => recognize(text, DEFAULT_POLICY, false).classes.filter(name => name !== 'secret')

test('every note matches its recorded classes in the labeled corpus', () => {
  assert.ok(notes.length > 0)
  for (const { id, text, classes, recognized } of notes) {
    assert.deepEqual(noteClasses(text), recognized ?? classes, id)
  }
})

test('appending a work sentence preserves personal classes', () => {
  const sentences = [
    ' Keep it out of the API logs.',
    ' Do not commit it to the repo.',
    ' Never cache it on the server.',
    ' See portal.example.ca.',
    '; reassign the PR queue.',
    ' 不要写进接口日志。',
  ]
  for (const { id, text, classes } of notes) {
    if (classes.length === 0) continue
    const found = noteClasses(text)
    const ended = '.!?;。！？；'.includes(text.trimEnd().slice(-1))
    for (const sentence of sentences) {
      const separator = ended || sentence.startsWith(';') ? '' : '.'
      const after = noteClasses(text + separator + sentence)
      for (const name of found) assert.ok(after.includes(name), `${id} ${sentence}`)
    }
  }
})
