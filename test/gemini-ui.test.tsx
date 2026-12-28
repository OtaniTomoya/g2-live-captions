// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { editRecordEndpoint, newLlmRecord } from '../src/config'
import { $, click, configured, disabled, harness, input, ion, settle, top } from './helpers/ui'

it.each([true, false])(
  '§138 separates speech and generation keys on the same Google host, onboarding %s',
  async (onboarding) => {
    const llm = newLlmRecord('gemini', 'llm-google')
    const saved = { ...editRecordEndpoint(llm, llm.endpoint.baseUrl, 'fixture-generation'), model: 'fixture-model' }
    const settings = configured({ onboarded: !onboarding, llmProviders: [saved], activeLlmId: saved.id })
    const h = await harness(settings)
    const probe = vi.spyOn(h.controller, 'testStt').mockResolvedValue({ ok: true, message: '接続できました' })
    if (onboarding) {
      await click($('[data-testid="ob-start"]'))
      await click($('[data-testid="ob-skip"]'))
      await ion($('[data-testid="ob-stt"]'), 'ionChange', { value: 'gemini-speech' })
    } else {
      h.env.nav.selectTab('settings')
      await settle()
      await click($('[data-testid="nav-stt"]'))
      h.overlays.chooseAnswers.push('gemini-speech')
      await click($('[data-testid="add-provider"]'))
    }
    expect(top().textContent).toContain('音声はGoogleに送信')
    expect(top().textContent).toContain('料金')
    expect(top().textContent).toContain('1日のAI呼び出し')
    expect(disabled($('[data-testid="test-provider"]'))).toBe(true)
    for (const field of ['baseUrl', 'model'])
      expect($('[data-field="' + field + '"]').hasAttribute('readonly')).toBe(true)
    await input($('[data-field="apiKey"]'), 'fixture-speech')
    await click($('[data-testid="test-provider"]'))
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({
        presetId: 'gemini-speech',
        endpoint: expect.objectContaining({ apiKey: 'fixture-speech', baseUrl: llm.endpoint.baseUrl }),
      }),
    )
    await click($('[data-testid="save-provider"]'))
    const result = h.store.get().settings
    const speech = result.sttProviders.at(-1)!
    expect(speech).toMatchObject({
      presetId: 'gemini-speech',
      model: 'gemini-3.1-flash-lite',
      endpoint: { apiKey: 'fixture-speech' },
    })
    expect(result.activeSttId).toBe(onboarding ? speech.id : settings.activeSttId)
    expect(result.llmProviders).toEqual([saved])
  },
)
