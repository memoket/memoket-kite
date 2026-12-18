import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

// Bundle shared TypeScript the same way the shipped runtime resolves its imports.
export async function importSource(relativePath) {
  const { outputFiles } = await build({
    absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
    entryPoints: [fileURLToPath(new URL(relativePath, import.meta.url))],
    platform: 'node', format: 'esm', target: 'node20', bundle: true, write: false,
  })
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
}

export function event(id, tool, input, output) {
  return {
    hook_event_name: 'PostToolUse', session_id: 'sample-thread', cwd: '/fictional/work',
    tool_name: tool, tool_use_id: id, tool_input: input, tool_response: output,
  }
}
