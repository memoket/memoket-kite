import type { On } from 'claude-code'
import type { Access, Health, TaskMeta } from '../../types'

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
  const turn = observation<string>(clock)
  const finished = observation<Access[]>(clock)
  let rows: Access[] = []

  on('state.set', async (_, e, next) => {
    const write = e as unknown as StateWrite
    record(write)
    const result = await next(e)
    if ('value' in result && result.value?.isSet) {
      const { value } = write.value as { value: unknown }
      if (write.key === 'rows') rows = value as Access[]
      if (write.key === 'health') health.publish(value as Health)
      if (write.key === 'task') task.publish(value as TaskMeta)
      if (write.key === 'liveStarted') turn.publish(value as string)
    }
    return result
  })

  // The drain asks for context after committing the task and raising alerts.
  on('session.usage', (_, e, next) => {
    const breakdown = (e as { breakdown?: string } | undefined)?.breakdown
    if (breakdown === undefined) finished.publish(rows)
    return usage ? { value: usage(breakdown) } as never : next(e)
  })

  return {
    call: (id: string) => finished.waitFor(batch => batch.some(row => row.id === id)),
    task: task.waitFor,
    health: health.waitFor,
    turn: (id: string) => turn.waitFor(session => session === id),
  }
}
