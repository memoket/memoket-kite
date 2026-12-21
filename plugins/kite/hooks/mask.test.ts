import type { BuiltinToolResults, ToolCallResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { examples, pemBody, pemEnd, pemStart } from './fixtures/mask-cases'
import { toolSecrets } from './fixtures/tool-secrets'
import { maskOutput, OUTPUT_LIMIT } from './mask'

const key = toolSecrets.mask[0]![1].join('')
const name = 'VOICEPRINT_MODEL_API_KEY'
const line = `${name}=${key}`
const masked = `${name}=[secret ${name}]`
const failed = { deny: 'KITE could not check this output for secrets' }

const results = {
  Read: (content: string) => ({
    type: 'text', file: { filePath: '.env', content, numLines: 1, startLine: 1, totalLines: 1 },
  } satisfies BuiltinToolResults['Read']),
  Bash: (text: string) => ({
    stdout: text, stderr: 'again: ' + text, interrupted: false, structuredContent: [{ text }],
  } satisfies BuiltinToolResults['Bash']),
  Grep: (content: string) => ({ mode: 'content', numFiles: 1, filenames: ['.env'], content, numLines: 1 }),
  Glob: (path: string) => ({ durationMs: 2, numFiles: 2, filenames: ['.env', path], truncated: false }),
  WebFetch: (result: string) => ({
    bytes: 240, code: 200, codeText: 'OK', result, durationMs: 23, url: 'https://docs.example.org',
  } satisfies BuiltinToolResults['WebFetch']),
  NotebookRead: (text: string) => ({ cells: [{ cell_type: 'code', source: 'print(config)', outputs: [{ text }] }] }),
  mcp__lab__inspect: (text: string) => ({
    content: [{ type: 'text', text }], structuredContent: { rows: [[text, null, true, 8]] },
  }),
}

for (const [tool, output] of Object.entries(results)) {
  test(`${tool} returns a masked copy with the original schema and no raw message`, async ($, on) => {
    const original = output(line)
    on('tool.call', () => ({ result: original, text: line, ref: 9, isReadOnly: true }))
    const ran = await $.tool.call({ tool } as never)
    expect(ran).toEqual({ result: output(masked) })
    expect(JSON.stringify(ran)).not.toContain(key)
    expect(original).toEqual(output(line))
  })
}

for (const tool of ['Read', 'Bash', 'Grep', 'WebFetch', 'mcp__lab__inspect'] as const) {
  test(tool + ' masks recognized values and preserves benign output', async ($, on) => {
    let core: ToolCallResult
    on('tool.call', () => core)
    const output = results[tool]
    const prefix = tool === 'Grep' ? 'sample.env:37:' : ''
    for (const [label, input, masked] of examples) {
      const text = prefix + input
      core = { result: output(text), text, ref: 42, context: ['keep this'] }
      const ran = await $.tool.call({ tool } as never)
      const expected = masked === undefined ? core : { result: output(prefix + masked), context: core.context }
      expect({ label, ran }).toEqual({ label, ran: expected })
      if (masked === undefined) expect(maskOutput(core)).toBe(core)
    }
    core = { result: line, text: line, ref: 5, isError: true }
    expect(await $.tool.call({ tool } as never)).toEqual(failed)
  })
}

test('Grep preserves context line numbers and both edges of a prefixed PEM block', async ($, on) => {
  const head = 'key:1:' + pemStart + 'key:2:'
  const foot = '\r\nkey:4:-----END RSA PRIVATE KEY-----'
  const text = 'file.env-12-' + line + '\n' + head + pemBody.replace('\r\n', '\r\nkey:3:') + foot
  on('tool.call', () => ({ result: results.Grep(text), text, ref: 1 }))
  expect(await $.tool.call({ tool: 'Grep', pattern: 'key' } as never)).toEqual({
    result: results.Grep('file.env-12-' + masked + '\n' + head + '[secret]' + foot),
  })
})

test('a second scan preserves KITE placeholders and core messages', () => {
  for (const [, , text] of examples) {
    if (text === undefined) continue
    const core = { result: results.Read(text), text, ref: 9 }
    expect(maskOutput(core)).toBe(core)
  }
})

test('plain and coloured copies of the same credential disappear together', () => {
  const stdout = 'password=\x1b[31mSun\x1b[1mfish93!\x1b[0m'
  const stderr = 'also Sunfish93!'
  expect(maskOutput({ result: { stdout, stderr } })).toEqual({
    result: { stdout: 'password=\x1b[31m[secret password]\x1b[0m', stderr: 'also [secret]' },
  })
})

test('a clean result keeps the exact core object and messages', () => {
  const text = toolSecrets.keep.join('\n')
  const core = { result: results.Bash(text), text, ref: 78, context: ['next step'] }
  expect(maskOutput(core)).toBe(core)
  const denied = { deny: 'not permitted' }
  expect(maskOutput(denied)).toBe(denied)
})

test('notebook cells, structured credentials and copies of the same value stay masked', () => {
  const password = 'BlueBird92!'
  const result = {
    type: 'notebook', file: { filePath: 'demo.ipynb', cells: [
      { source: 'print(config)', outputs: [{ password, text: 'password: ' + password }] },
      { source: key, outputs: [] },
    ] },
  } satisfies BuiltinToolResults['Read']
  const ran = maskOutput({ result, text: key, ref: 2 })
  expect(ran).toEqual({ result: {
    type: 'notebook', file: { filePath: 'demo.ipynb', cells: [
      { source: 'print(config)', outputs: [{ password: '[secret password]', text: 'password: [secret password]' }] },
      { source: '[secret]', outputs: [] },
    ] },
  } })
  expect(JSON.stringify(ran)).not.toContain(password)
  expect((ran.result as typeof result).file.cells[1]!.outputs).not.toBe(result.file.cells[1]!.outputs)
})

test('structured MCP headers and repeated values are masked alongside a visible Stripe test key', async ($, on) => {
  const apiKey = 'Sunfish93!'
  const stripe = 'rk_test_' + 'mIx2FavL135IkDy04gY02LkC263J74c4'
  const result = { apiKey, message: apiKey, Authorization: 'Bearer rose91green', stripe_secret_key: stripe }
  on('tool.call', () => ({ result, text: JSON.stringify(result), ref: 8 }))
  expect(await $.tool.call({ tool: 'mcp__lab__inspect' })).toEqual({
    result: { apiKey: '[secret apiKey]', message: '[secret]', Authorization: 'Bearer [secret]', stripe_secret_key: stripe },
  })
})

test('unrelated tools pass unchanged', async ($, on) => {
  const core = { result: { text: line }, text: line, ref: 3 }
  on('tool.call', () => core)
  for (const tool of ['Edit', 'Write', 'WebSearch', 'ReadMore', 'other__lab__inspect']) {
    expect(await $.tool.call({ tool } as never)).toEqual(core)
  }
})

test('maskSecrets false bypasses masking and the scan limit', { options: { maskSecrets: false } }, async ($, on) => {
  const core = { result: results.Bash(line), text: line, ref: 4 }
  on('tool.call', () => core)
  for (const tool of Object.keys(results)) expect(await $.tool.call({ tool } as never)).toEqual(core)
  core.result.stdout = 'x'.repeat(OUTPUT_LIMIT + 1)
  expect(await $.tool.call({ tool: 'Bash', command: 'pwd' })).toEqual(core)
})

test('a masking failure withholds the result without the exception or raw messages', () => {
  const result = { first: line, get last() { throw new Error(key) } }
  expect(maskOutput({ result, text: line, ref: 5 })).toEqual(failed)
})

test('errors with secrets are withheld and clean errors stay errors', () => {
  const core: ToolCallResult = { result: undefined, text: 'No such file', isError: true, ref: 2 }
  expect(maskOutput(core)).toBe(core)
  expect(maskOutput({ ...core, text: line })).toEqual(failed)
  expect(maskOutput({ ...core, result: key })).toEqual(failed)
  expect(maskOutput({ result: 42, text: line, ref: 2 })).toEqual(failed)
  expect(maskOutput({ deny: line })).toEqual(failed)
})

test('large reads, shell output and Grep keep clean messages and mask the last line', async ($, on) => {
  const large = 'src/module.ts:43:export const timeout = 3000\n'.repeat(7500)
  let core: ToolCallResult
  on('tool.call', () => core)
  for (const tool of ['Read', 'Bash', 'Grep'] as const) {
    const output = results[tool]
    core = { result: output(large), text: large, ref: 11 }
    expect(maskOutput(core)).toBe(core)
    expect(await $.tool.call({ tool } as never)).toEqual(core)
    core = { result: output(large + line), text: large + line, ref: 12 }
    expect(await $.tool.call({ tool } as never)).toEqual({ result: output(large + masked) })
  }
})

test('labels, phrases and PEM bodies can cross the former limit', () => {
  const prefix = ' '.repeat(262_144 - 6)
  expect(maskOutput({ result: prefix + line })).toEqual({ result: prefix + masked })
  const seed = examples.find(([label]) => label === 'seed')!
  expect(maskOutput({ result: prefix + seed[1] }).result).toBe(prefix + seed[2])
  const body = (pemBody + '\r\n').repeat(4100) + pemBody
  const file = pemStart + body + pemEnd
  expect(maskOutput({ result: { stdout: file, stderr: body } })).toEqual({
    result: { stdout: pemStart + '[secret]' + pemEnd, stderr: '[secret]' },
  })
})

test('resource limits withhold excessive or fragmented output', async ($, on) => {
  const prefix = ' '.repeat(OUTPUT_LIMIT - line.length)
  const large = { result: { a: prefix, b: [line + ' '] }, text: line }
  on('tool.call', () => large)
  const ran = await $.tool.call({ tool: 'mcp__lab__inspect' })
  expect(ran.deny).toContain('exceeds the secret scan limit')
  expect(JSON.stringify(ran)).not.toContain(key)
  expect(maskOutput({ result: Array(20_000).fill('') })).toEqual(ran)
  let deep: unknown = line
  for (let depth = 0; depth < 65; depth++) deep = [deep]
  expect(maskOutput({ result: deep })).toEqual(ran)
})

test('dense secrets and malformed inputs take linear time', () => {
  function elapsed(text: string): number {
    const samples: number[] = []
    for (let i = 0; i < 5; i++) {
      const start = performance.now()
      const ran = maskOutput({ result: text })
      samples.push(performance.now() - start)
      expect(ran.deny).toBeUndefined()
    }
    return samples.sort((a, b) => a - b)[2]!
  }
  for (const input of [
    (n: number) => 'password=Kit29Bird\n'.repeat(n),
    (n: number) => '"password:' + ' '.repeat(n * 14) + 'no closing quote',
    (n: number) => 'seed 12345678901234!'.repeat(n),
    (n: number) => 'token=cfg.value:'.repeat(n),
    (n: number) => 'seed legal winner thank year wave sausage worth useful legal winner thank yellow '.repeat(n / 2),
  ]) {
    const small = elapsed(input(1200))
    expect(elapsed(input(4800))).toBeLessThan(9 * small + 5)
  }
})

test('one quiet line confirms masking without exposing the value', async ($, on) => {
  let id = ''
  on('tool.call', (_, e) => {
    id = e.tool_use_id
    return { result: { stdout: line, stderr: '', interrupted: false }, text: line }
  })
  await $.tool.call({ tool: 'Bash', command: 'printenv' })
  const ui = await $.ui.mount({
    plugin: 'kite', surface: 'terminal', component: 'ToolUse', requestId: id,
    props: { tool_use_id: id, tool: 'Bash', input: {}, isRunning: false, isErrored: false, isInterrupted: false },
  })
  expect((await ui.find({ type: 'Text', text: `KITE masked 1 secret (${name})` }))?.props.dimColor).toBe(true)
  expect(await ui.find({ type: 'Text', text: key })).toBeUndefined()
  await ui.unmount()
})

test('a value echoed before its label or inside another field is masked too', () => {
  const password = 'ice 🔐 blue'
  const result = { stderr: `again: ${password}!`, stdout: `"password: ${password}"`, details: [password] }
  expect(maskOutput({ result, ref: 1, text: password, context: [password] })).toEqual(failed)
  expect(maskOutput({ result: 1, context: [line] })).toEqual(failed)
  expect(maskOutput({ result, ref: 1, text: password })).toEqual({
    result: { stderr: 'again: [secret]!', stdout: '"password: [secret password]"', details: ['[secret]'] },
  })
})

test('hashes, fixtures and provider examples stay readable while a labeled token is masked', () => {
  const digest = 'adf05165f74a4ff4920ca8ddc8330c03'
  const text = [
    'cache_key=' + digest, 'commit ' + digest + 'e421f55b', 'token_hash=' + digest,
    'KEY=12d37ad2-9be8-45a4-a051-4110f77c9aca', 'API_KEY=process.env.API_KEY',
    'data: ' + btoa('Fixture number 473. A block of text for the import test.'),
    'integrity: sha512-' + btoa('fixture/checksum') + '==', 'sk-ant-' + 'Xy01'.repeat(12),
    'sk-proj-' + 'abcdeF12gHiJkmNopQRw49QpUgtABegH8c9HiD',
    'KEY=AKIAIOSFODNN7EXAMPLE', 'password: <enter-password>', 'card 4111 1111 1111 1111',
  ].join('\n')
  const core = { result: text, text, ref: 4 }
  expect(maskOutput(core)).toBe(core)
  expect(maskOutput({ result: 'ACCESS_TOKEN=' + digest })).toEqual({ result: 'ACCESS_TOKEN=[secret ACCESS_TOKEN]' })
})

test('a long PEM body cannot leak past the display detector limit', () => {
  const body = toolSecrets.mask.find(([prefix]) => prefix.includes('BEGIN PRIVATE KEY'))![1].join('')
  const result = '-----BEGIN PRIVATE KEY-----\n' + body.repeat(950) + '\n-----END PRIVATE KEY-----'
  const ran = maskOutput({ result })
  expect(ran.result).toContain('[secret]')
  expect(ran.result).not.toContain(body.slice(-24))
})

test('KITE memory cards use the masked result and keep ordinary note titles', async ($, on) => {
  const card = '4539 1488 0343 6467'
  const tool = 'mcp__kite_memory__recall'
  let id = ''
  on('session.id', () => ({ value: 'masked-note-test' }))
  on('tool.call', (_, e) => {
    id = e.tool_use_id
    const text = JSON.stringify({ notes: [{ id: '1', text: card }, { id: '2', text: 'Sprint goals' }] })
    return { result: [{ type: 'text', text }], text }
  })
  const ran = await $.tool.call({ tool, query: 'sprint' })
  expect(JSON.stringify(ran)).not.toContain(card)
  const ui = await $.ui.mount({
    plugin: 'kite', surface: 'terminal', component: 'ToolUse', requestId: id,
    props: { tool_use_id: id, tool, input: {}, isRunning: false, isErrored: false, isInterrupted: false },
  })
  const row = (await ui.findAll({ type: 'Text' })).map(t => t.text).join(' ')
  expect(row).toContain('Sprint goals')
  expect(row).not.toContain(card)
  expect(row).toContain('KITE masked 1 secret')
  await ui.unmount()
})

test('multiple environment, JSON and YAML credentials keep their names and surrounding text', () => {
  const result = [
    'KEY=Alpha97!',
    '  password: "blue sky"',
    '{"accessToken":"A92xt7","public":true,"client_secret":"Breeze3!"}',
    'connection ready',
  ].join('\n')
  expect(maskOutput({ result }).result).toBe([
    'KEY=[secret KEY]',
    '  password: "[secret password]"',
    '{"accessToken":"[secret accessToken]","public":true,"client_secret":"[secret client_secret]"}',
    'connection ready',
  ].join('\n'))
})
