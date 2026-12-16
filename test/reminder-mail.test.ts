import { expect, it } from 'vitest'
import { parseSettings, redact, unsafeModelLabel } from '../src/config'

it('recognizes the private mail format before settings exist', () => {
  const s = parseSettings('')
  const simulated = 'g2rm_' + 'a'.repeat(42) + 'A'
  expect(redact(simulated, s)).not.toContain(simulated)
  expect.soft(unsafeModelLabel(simulated, s)).toBe(true)
  expect.soft(redact('label' + simulated + 'suffix', s)).not.toContain(simulated)
  expect.soft(redact(simulated.slice(0, -1) + '-', s)).not.toContain(simulated.slice(0, -1))
})

import { applyEndpointEdit, credentialFor } from '../src/config'

it.each(['https://api.openai.com/v1', 'https://api.deepgram.com', 'https://api.tavily.com'])(
  'blocks mail credentials pasted into %s',
  (url) => {
    const empty = { apiKey: '', baseUrl: '', keyOrigin: '' }
    expect(credentialFor(applyEndpointEdit(empty, url, 'other-key'))).toBe('other-key')
    expect(credentialFor(applyEndpointEdit(empty, url, 'g2rm_' + 'a'.repeat(42) + 'A')) === null).toBe(true)
  },
)
