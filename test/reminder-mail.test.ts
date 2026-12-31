import { describe, expect, it } from 'vitest'
import {
  applyEndpointEdit,
  credentialFor,
  newLlmRecord,
  newSttRecord,
  parseSettings,
  redact,
  unsafeModelLabel,
  validateLlmRecord,
  validateSttRecord,
} from '../src/config'
import { sdkTarget } from '../src/stt/deepgram'

const prefixes = ['g2dg_', 'g2rm_', 'g2sc_', 'g2sl_', 'g2br_', 'g2pw_', 'g2pr_', 'g2ac_', 'g2ar_', 'g2bc_', 'g2bk_']
describe.each(prefixes)('dedicated credential %s', (prefix) => {
  it('recognizes the private service format before settings exist', () => {
    const s = parseSettings('')
    const simulated = prefix + 'a'.repeat(42) + 'A'
    expect(redact(simulated, s)).not.toContain(simulated)
    expect.soft(unsafeModelLabel(simulated, s)).toBe(true)
    expect.soft(redact('label' + simulated + 'suffix', s)).not.toContain(simulated)
    expect.soft(redact(simulated.slice(0, -1) + '-', s)).not.toContain(simulated.slice(0, -1))
  })

  it.each(['https://api.openai.com/v1', 'https://api.deepgram.com', 'https://api.tavily.com'])(
    'blocks service credentials pasted into %s',
    (url) => {
      const empty = { apiKey: '', baseUrl: '', keyOrigin: '' }
      expect(credentialFor(applyEndpointEdit(empty, url, 'other-key'))).toBe('other-key')
      expect(credentialFor(applyEndpointEdit(empty, url, prefix + 'a'.repeat(42) + 'A')) === null).toBe(true)
    },
  )

  it('rejects a service credential even for an optional key', () => {
    const r = newLlmRecord('openai', 'fake')
    expect(
      validateLlmRecord({
        ...r,
        presetId: 'custom',
        endpoint: applyEndpointEdit(r.endpoint, r.endpoint.baseUrl, prefix + 'b'.repeat(43)),
      }),
    ).toContainEqual(expect.objectContaining({ field: 'llm.apiKey', message: '専用サービスのキーは使用できません' }))
  })

  it('rejects a service credential in a provider model or URL', () => {
    const model = prefix + 'a'.repeat(43)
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
})
