export type Chip = { items: number }

declare module 'claude-code' {
  interface PluginState {
    kite: {
      chip: StateFamily<Shaped<Chip | null>>
    }
  }
}
