export type Health = {
  errors: number
  byStage: Record<string, number>
}

/** Titles, writers and policy labels stay in module memory. */
export type Chip = { items: number }

export type Levels = Record<'ordinary' | 'private' | 'high', number>

export type TaskMeta = {
  sessionId: string
  items: number
  byLevel: Levels
  bySource: Record<string, Levels>
  isLoaded: boolean
}

declare module 'claude-code' {
  interface PluginState {
    kite: {
      health: Shaped<Health>
      chip: StateFamily<Shaped<Chip | null>>
      task: Shaped<TaskMeta>
    }
  }
}
