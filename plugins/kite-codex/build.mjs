import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const dist = join(root, 'dist')
const defaults = { absWorkingDir: root, bundle: true, write: false, legalComments: 'eof' }

export async function artifacts() {
  const [runtime, client, template] = await Promise.all([
    build({
      ...defaults, entryPoints: ['src/hook.ts', 'src/server.ts'], outdir: 'dist',
      outExtension: { '.js': '.mjs' }, platform: 'node', format: 'esm', target: 'node20',
    }),
    build({
      ...defaults, entryPoints: ['src/pane-client.ts'], platform: 'browser',
      format: 'iife', target: 'es2022',
    }),
    readFile(join(root, 'src/pane.html'), 'utf8'),
  ])
  const marker = '/* KITE_PANE_SCRIPT */'
  if (template.split(marker).length !== 2) throw new Error('Expected one pane script placeholder')
  const script = client.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
  const files = new Map(runtime.outputFiles.map(file => [basename(file.path), file.text]))
  files.set('pane.html', template.replace(marker, () => script))
  return files
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = await artifacts()
  await mkdir(dist, { recursive: true })
  await Promise.all([...files].map(([name, text]) => writeFile(join(dist, name), text)))
}
