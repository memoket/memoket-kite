import { DISPLAY_CLASSES } from './display-data'
import type { MemoryItem } from './model'

export function classWord(name: string): string {
  return Object.hasOwn(DISPLAY_CLASSES, name) ? name.charAt(0).toUpperCase() + name.slice(1) : name
}

const REASON_WORDS = new Map([
  ['key', 'Key'],
  ['key_name', 'Name only'],
  ['others_words', 'Their words'],
  ['about_you', 'About you'],
  ['mail_full', 'Mail'],
])

export function reasonWord({ reason, source }: MemoryItem): string | undefined {
  if (reason === undefined) return undefined
  return source === 'shared' ? classWord(reason) : REASON_WORDS.get(reason) ?? classWord(reason)
}
