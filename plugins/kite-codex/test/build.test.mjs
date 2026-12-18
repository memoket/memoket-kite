import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { buildHook } from '../build.mjs'

test('the shipped plugin matches a fresh build', async () => {
  const { outputFiles } = await buildHook()
  const dist = new URL('../dist/', import.meta.url)
  const entries = await readdir(dist, { withFileTypes: true })
  assert.deepEqual(entries.map(entry => entry.name), ['hook.mjs'])
  assert.ok(entries[0].isFile())
  const shipped = await readFile(new URL('hook.mjs', dist))
  assert.ok(shipped.equals(outputFiles[0].contents), 'hook.mjs differs from its source. Run npm run build.')
})

test('neither host loads governance test fixtures', async () => {
  const { metafile } = await build({
    absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
    entryPoints: ['src/hook.ts', '../kite/hooks/register.tsx'],
    platform: 'node', format: 'esm', bundle: true, external: ['claude-code'],
    write: false, outdir: 'dist', metafile: true,
  })
  const inputs = Object.keys(metafile.inputs)
  assert.deepEqual(inputs.filter(path => path.includes('/fixtures/')), [])
})
