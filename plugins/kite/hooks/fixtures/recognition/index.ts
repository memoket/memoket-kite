import type { Policy } from '../policy-data'
import { holdsNoteSecret } from './secrets'
import { noteWordsFound } from './sensitivity'

/** The classes a text touches, `secret` included, sorted; and for each other one its distinct matched strings, sorted. */
export type Recognition = { classes: string[]; matched: Record<string, string[]> }

export function recognize(text: string, policy: Policy, talk: boolean): Recognition {
  const found = noteWordsFound(text, policy, talk)
  const classes = [...found.keys()]
  const isSecret = holdsNoteSecret(text)
  if (isSecret) classes.push('secret')
  return { classes: classes.sort(byCodePoint), matched: Object.fromEntries([...found].map(([name, seen]) => [name, [...seen].sort(byCodePoint)])) }
}

// JavaScript sorts UTF-16 units by default. Conformance requires Python code point order.
function byCodePoint(a: string, b: string): number {
  let i = 0
  while (i < a.length && i < b.length) {
    const x = a.codePointAt(i)!
    const y = b.codePointAt(i)!
    if (x !== y) return x - y
    i += x > 0xffff ? 2 : 1
  }
  return a.length - b.length
}
