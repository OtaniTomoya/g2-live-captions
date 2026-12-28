// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach } from 'vitest'
import { SPEECH_SERVERS } from '../src/providers'

beforeEach(() => {
  vi.stubGlobal('origin', 'https://app.example.invalid')
  ;(SPEECH_SERVERS as Set<string>).add('https://speech.example.invalid')
})
afterEach(() => {
  ;(SPEECH_SERVERS as Set<string>).delete('https://speech.example.invalid')
  vi.unstubAllGlobals()
})

import { expect, it, vi } from 'vitest'
import { editRecordEndpoint, newLlmRecord, newSttRecord } from '../src/config'
import { $, click, configured, disabled, harness, input, ion, settle, top } from './helpers/ui'

it.each([true, false])('§139 offers a private speech endpoint, onboarding %s', async (onboarding) => {
  const llm = newLlmRecord('gemini', 'llm-google')
  const saved = { ...editRecordEndpoint(llm, llm.endpoint.baseUrl, 'fixture-generation'), model: 'fixture-model' }
  const settings = configured({ onboarded: !onboarding, llmProviders: [saved], activeLlmId: saved.id })
  const h = await harness(settings)
  const probe = vi.spyOn(h.controller, 'testStt').mockResolvedValue({ ok: true, message: '接続できました' })
  if (onboarding) {
    await click($('[data-testid="ob-start"]'))
    await click($('[data-testid="ob-skip"]'))
    await ion($('[data-testid="ob-stt"]'), 'ionChange', { value: 'hosted' })
  } else {
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-stt"]'))
    h.overlays.chooseAnswers.push('hosted')
    await click($('[data-testid="add-provider"]'))
  }
  expect(top().textContent).toContain('音声を上記のサーバーに送ります')
  expect(top().textContent).toContain('料金')
  expect(top().textContent).toContain('保存方針')
  expect(disabled($('[data-testid="test-provider"]'))).toBe(true)
  for (const field of ['baseUrl']) expect($('[data-field="' + field + '"]').hasAttribute('readonly')).toBe(true)
  await input($('[data-field="apiKey"]'), 'fixture-speech')
  await click($('[data-testid="test-provider"]'))
  expect(probe).toHaveBeenCalledWith(
    expect.objectContaining({
      presetId: 'hosted',
      endpoint: expect.objectContaining({ apiKey: 'fixture-speech', baseUrl: 'https://speech.example.invalid/v1' }),
    }),
  )
  await click($('[data-testid="save-provider"]'))
  const result = h.store.get().settings
  const speech = result.sttProviders.at(-1)!
  expect(speech).toMatchObject({
    presetId: 'hosted',
    model: 'whisper-1',
    endpoint: { apiKey: 'fixture-speech' },
  })
  expect(result.activeSttId).toBe(onboarding ? speech.id : settings.activeSttId)
  expect(result.llmProviders).toEqual([saved])
})

it('resumes onboarding without a removed private server or its key', async () => {
  const old = editRecordEndpoint(newSttRecord('hosted', 'old'), 'https://speech.example.invalid/v1', 'fixture-old')
  ;(SPEECH_SERVERS as Set<string>).clear()
  await harness(configured({ onboarded: false, sttProviders: [old], activeSttId: old.id }))
  await click($('[data-testid="ob-start"]'))
  await click($('[data-testid="ob-skip"]'))
  expect($('[data-testid="ob-stt"]').getAttribute('value')).toBe('deepgram')
  expect($('[data-field="apiKey"]').getAttribute('value')).toBe('')
})
