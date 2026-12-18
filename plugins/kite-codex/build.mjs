import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

export async function buildHook(write = false) {
  return build({
    absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
    entryPoints: ['src/hook.ts'], outfile: 'dist/hook.mjs',
    platform: 'node', format: 'esm', target: 'node20', bundle: true, write, legalComments: 'eof',
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildHook(true)
