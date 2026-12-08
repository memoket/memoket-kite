import { HOOK_EVENTS, observe, runtimeEnv } from './alerts'
import { MAX_RECORD_BYTES } from './limits'
import { pruneThreads } from './retention'

// The host can close its end of the alert pipe while this detached hook is completing.
process.stdout.on('error', () => {})

try {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes <= MAX_RECORD_BYTES) chunks.push(chunk)
  }
  if (bytes <= MAX_RECORD_BYTES) {
    const event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    const env = runtimeEnv()
    const message = await observe(event, env)
    if (message) process.stdout.write(JSON.stringify({ systemMessage: message }) + '\n')
    if (HOOK_EVENTS.includes(event.hook_event_name)) pruneThreads(env.pluginData, event.session_id, env.pluginRoot)
  }
} catch {
  // A malformed event or unavailable data directory may have no safe place to record a failure.
  // The detached hook must still exit successfully and keep host and tool details off stdout.
}
