export type ItemLevel = 'ordinary' | 'private' | 'high'
export type ItemSource = 'shared' | 'calendar' | 'mail' | 'meetings' | 'chat' | 'docs' | 'files' | 'photos' | 'memory' | 'keys' | 'other'
export type ItemKind = 'event' | 'mail' | 'recording' | 'doc' | 'image' | 'note' | 'key' | 'chat'

export type MemoryItem = {
  source: ItemSource
  kind: ItemKind
  title: string
  depth: 'name' | 'subject' | 'excerpt' | 'full'
  level: ItemLevel
  reason?: string
  ref?: string
  writer?: string
  recording?: boolean
  classes?: string[]
  requestable?: boolean
  agentId?: string
  hasNoKeyValue?: boolean
}

export function isHeldNote(item: Pick<MemoryItem, 'source' | 'depth'>): boolean {
  return item.source === 'shared' && item.depth === 'subject'
}
