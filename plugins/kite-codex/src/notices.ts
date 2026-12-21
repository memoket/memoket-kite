import { isHeldNote, type MemoryItem } from '../../kite/hooks/model'
import { oneLine } from '../../kite/hooks/items'
import { classWord, reasonWord } from '../../kite/hooks/view'
import type { WriteResult } from '../../kite/hooks/writes'

const NOTICE_LIMIT = 256

export function writeNotice(result: WriteResult | undefined): string {
  if (!result) return 'KITE: Write result unavailable.'
  const totals = `KITE: ${result.summary}.`
  const names = result.placeholders ?? []
  let notice = totals
  for (let n = 1; n <= names.length; n++) {
    const more = n < names.length ? `, +${names.length - n} more` : ''
    const full = `${totals} Keychain (${names.slice(0, n).join(', ')}${more}).`
    if (full.length > NOTICE_LIMIT) break
    notice = full
  }
  return notice
}

export function memoryNotice(notes: readonly MemoryItem[]): string {
  const read = notes.filter(note => !isHeldNote(note))
  const held = notes.filter(isHeldNote)
  const classes = new Map<string, number>()
  for (const note of held) {
    for (const name of note.classes ?? []) classes.set(name, (classes.get(name) ?? 0) + 1)
  }
  read.sort((a, b) => Number(b.level === 'high') - Number(a.level === 'high'))
  const titles = read.slice(0, 3).map(item => {
    const reason = item.level === 'high' && reasonWord(item)
    return oneLine((reason ? reason + ': ' : '') + (item.title || item.kind), 28)
  })
  if (read.length > titles.length) titles.push('+' + (read.length - titles.length) + ' more')
  const list = (parts: string[]) => parts.length ? ' (' + parts.join(', ') + ')' : ''
  const totals = `KITE: ${read.length} note${read.length === 1 ? '' : 's'} read${list(titles)}. ${held.length} held`
  const labels: string[] = []
  let notice = totals + '.'
  for (const [name, count] of classes) {
    labels.push(count + ' ' + classWord(name))
    const full = totals + list(labels) + '.'
    if (full.length > NOTICE_LIMIT) break
    const left = classes.size - labels.length
    if (!left) return full
    const more = '+' + left + ' more class' + (left === 1 ? '' : 'es')
    const shortened = totals + list([...labels, more]) + '.'
    if (shortened.length <= NOTICE_LIMIT) notice = shortened
  }
  return notice
}
