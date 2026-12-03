import { observe, runtimeEnv } from './alerts'
import { MAX_RECORD_BYTES } from './limits'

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
    const message = await observe(event, runtimeEnv())
    if (message) process.stdout.write(JSON.stringify({ systemMessage: message }) + '\n')
  }
} catch {
  // A malformed event or unavailable data directory may have no safe place to record a failure.
  // The detached hook must still exit successfully and keep host and tool details off stdout.
}
