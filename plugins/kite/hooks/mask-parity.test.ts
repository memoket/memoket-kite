import { expect, test } from 'claude-code/testing'
import { toolSecrets } from './fixtures/tool-secrets'
import { maskOutput } from './mask'

test('tool masking replaces the same spans as Python secret recognition', () => {
  for (const [before, parts, after, name] of toolSecrets.mask) {
    const placeholder = name ? `[secret ${name}]` : '[secret]'
    expect(maskOutput({ result: before + parts.join('') + after }).result).toBe(before + placeholder + after)
  }
  for (const text of toolSecrets.keep) expect(maskOutput({ result: text }).result).toBe(text)
})
