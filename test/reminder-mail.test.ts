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

import { newLlmRecord, validateLlmRecord } from '../src/config'

it('rejects a mail credential even for an optional key', () => {
  const r = newLlmRecord('openai', 'fake')
  expect(
    validateLlmRecord({
      ...r,
      presetId: 'custom',
      endpoint: applyEndpointEdit(r.endpoint, r.endpoint.baseUrl, 'g2rm_' + 'b'.repeat(43)),
    }),
  ).toContainEqual(expect.objectContaining({ field: 'llm.apiKey' }))
})

import { newSttRecord, validateSttRecord } from '../src/config'
import { sdkTarget } from '../src/stt/deepgram'

it('rejects a mail credential in a provider model or URL', () => {
  const model = 'g2rm_' + 'a'.repeat(43)
  const r = newLlmRecord('openai', 'fake')
  const stt = newSttRecord('deepgram', 'stt')
  const endpoint = applyEndpointEdit(stt.endpoint, stt.endpoint.baseUrl, 'test')
  expect.soft(validateLlmRecord({ ...r, model })).toContainEqual(expect.objectContaining({ field: 'llm.model' }))
  expect
    .soft(validateLlmRecord({ ...r, endpoint: { ...r.endpoint, baseUrl: r.endpoint.baseUrl + '/' + model } }))
    .toContainEqual(expect.objectContaining({ field: 'llm.baseUrl' }))
  expect.soft(validateSttRecord({ ...stt, model })).toContainEqual(expect.objectContaining({ field: 'stt.model' }))
  expect.soft(sdkTarget({ ...stt, model, endpoint })).toBeNull()
})
