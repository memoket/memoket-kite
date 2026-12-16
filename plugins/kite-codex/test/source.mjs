import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

// Bundle shared TypeScript the same way the shipped runtime resolves its imports.
export async function importSource(relativePath, alias = {}) {
  const { outputFiles } = await build({
    absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
    entryPoints: [fileURLToPath(new URL(relativePath, import.meta.url))],
    platform: 'node', format: 'esm', target: 'node20', bundle: true, write: false, alias,
  })
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
}
