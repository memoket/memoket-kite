import type { On } from 'claude-code'
import type { Chip, Health, TaskMeta } from '../../types'

export type StateWrite = { plugin: string; key: string; id?: string; value: unknown }
type Clock = { settle(): Promise<void> }

export function observation<T>(clock?: Clock) {
  let latest: T | undefined
  const listeners = new Set<(value: T) => void>()

  function publish(value: T): void {
    latest = value
    for (const listener of listeners) listener(value)
  }

  async function waitFor(matches: (value: T) => boolean): Promise<T> {
    await clock?.settle()
    if (latest !== undefined && matches(latest)) return latest
    const value = await new Promise<T>(resolve => {
      const listener = (value: T) => {
        if (!matches(value)) return
        listeners.delete(listener)
        resolve(value)
      }
      listeners.add(listener)
    })
    await clock?.settle()
    return value
  }

  return { publish, waitFor }
}

/** The host runs the hooks in a separate module from the test. */
export function watchCapture(
  on: On,
  clock: Clock,
  record: (write: StateWrite) => void,
  usage?: (breakdown?: string) => unknown,
) {
  const task = observation<TaskMeta>(clock)
  const health = observation<Health>(clock)
  const chips = observation<{ id: string; chip: Chip }>(clock)

  on('state.set', async (_, e, next) => {
    const write = e as unknown as StateWrite
    record(write)
    const result = await next(e)
    if ('value' in result && result.value?.isSet) {
      const { value } = write.value as { value: unknown }
      if (write.key === 'chip' && write.id) chips.publish({ id: write.id, chip: value as Chip })
      if (write.key === 'health') health.publish(value as Health)
      if (write.key === 'task') task.publish(value as TaskMeta)
    }
    return result
  })

  on('session.usage', (_, e, next) => {
    const breakdown = (e as { breakdown?: string } | undefined)?.breakdown
    return usage ? { value: usage(breakdown) } as never : next(e)
  })

  return {
    chip: async (id: string) => (await chips.waitFor(row => row.id === id)).chip,
    task: task.waitFor,
    health: health.waitFor,
  }
}
