import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { fakeDollar } from './fixtures/task-host'
import { NOW } from './fixtures/transcripts'
import { continueInCodex } from './handoff'

test('Windows handoff preserves path arguments and verifies the source', async () => {
  const home = 'C:\\Users\\Reader & Co'
  const kite = home + '\\Scripts\\kite.exe'
  const session = '11111111-2222-4000-8000-000000000001'
  const transcriptPath = home + '/.claude/projects/demo/' + session + '.jsonl'
  const source = transcriptPath.replace(/\//g, '\\')
  const host: EngineInterface = fakeDollar({
    [home + '/.local/share/kite/kite.json']: { text: JSON.stringify({ kite }) + '\r\n', mtimeMs: NOW },
    [kite]: { text: '', mtimeMs: NOW },
    [transcriptPath]: { text: '{"type":"user","message":{"content":"Review"}}\n', mtimeMs: NOW },
  }).$
  host.session.id = async () => session
  host.session.info = async () => ({ platform: 'windows', transcriptPath, isHosted: false })
  host.env.get = async name => name === 'USERPROFILE' ? home : undefined
  host.clock.after = () => ({ cancel: () => {} })
  const prepared = {
    direction: 'to-codex', source, destination: 'Codex', session, target: null, title: 'Review', provider: 'OpenAI',
    revision: { size: 14, mtime: '12345' }, labels: [], crossing: { to: 'OpenAI', secrets: 0, classes: {}, items: [] },
  }
  const runs: string[][] = []
  let executed: unknown
  host.process = {
    run: async (argv: string[], options: { stdin: string }) => {
      runs.push(argv)
      if (argv[2] === 'execute') executed = JSON.parse(options.stdin)
      const answer = argv[2] === 'execute' ? { thread: 'thr-1', opened: true } : prepared
      return { exitCode: 0, stdout: JSON.stringify(answer) + '\r\n' }
    },
  } as never
  expect(await continueInCodex(host)).toBe('Continued in Codex.')
  expect(runs).toEqual([
    [kite, 'handoff', 'to-codex', '--transcript', source, '--prepare', '--json'],
    [kite, 'handoff', 'execute', '--json'],
  ])
  expect(executed).toEqual(prepared)

  prepared.source = source.replace('C:', 'D:')
  expect(await continueInCodex(host)).toBe('The handoff check was incomplete. Try again.')
  expect(runs.filter(argv => argv[2] === 'execute')).toHaveLength(1)
})
