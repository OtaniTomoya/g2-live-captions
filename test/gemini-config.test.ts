import { expect, it } from 'vitest'
import { credentialFor, editRecordEndpoint, newSttRecord, validateSttRecord } from '../src/config'
import { GEMINI_URL, STT_PRESETS } from '../src/providers'
import { sdkTarget } from '../src/stt/deepgram'

const fresh = newSttRecord('gemini-speech', 'dedicated')
const speech = editRecordEndpoint(fresh, GEMINI_URL, 'fixture-speech')
it('validates the speech record independently of text generation', () => {
  expect(credentialFor(fresh.endpoint)).toBeNull()
  expect(validateSttRecord(fresh)).not.toHaveLength(0)
  expect(validateSttRecord(speech)).toHaveLength(0)
  expect(validateSttRecord({ ...speech, model: 'another' })).not.toHaveLength(0)
  expect(sdkTarget(speech)).toBeNull()
  expect(validateSttRecord({ ...speech, languageMode: 'pinned', pinnedLanguage: 'fr' })).toHaveLength(0)
  expect(validateSttRecord({ ...speech, languageMode: 'pinned', pinnedLanguage: 'en-US' })).not.toHaveLength(0)
})
it.each(STT_PRESETS.filter((p) => p.id !== 'gemini-speech'))('does not cross credentials with $id', (p) => {
  const old = editRecordEndpoint(newSttRecord(p.id, 'old'), GEMINI_URL, 'fixture-old')
  expect(validateSttRecord(old)).not.toHaveLength(0)
  expect(sdkTarget(old)).toBeNull()
  expect(validateSttRecord(editRecordEndpoint(speech, p.baseUrl, 'fixture-speech'))).not.toHaveLength(0)
  expect(credentialFor(editRecordEndpoint(speech, p.baseUrl, '').endpoint)).toBeNull()
})
it.each(['/chat/completions', '?key=bad', '/extra', '#invalid'])('rejects a modified Gemini URL %s', (suffix) => {
  expect(validateSttRecord(editRecordEndpoint(speech, GEMINI_URL + suffix, 'fixture-speech'))).not.toHaveLength(0)
})
