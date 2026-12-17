import { describe, expect, it } from 'vitest'
import { applyEndpointEdit, credentialFor, type Endpoint, parseSettings } from '../src/config'

const openai: Endpoint = applyEndpointEdit(
  { baseUrl: '', apiKey: '', keyOrigin: '' },
  'https://api.openai.com/v1',
  'test-key-openai',
)

describe('key ↔ endpoint binding', () => {
  it('returns the key for the origin it was entered for', () => {
    expect(credentialFor(openai)).toBe('test-key-openai')
  })
  it('keeps the key when only the path changes', () => {
    const e = applyEndpointEdit(openai, 'https://api.openai.com/v2/', '')
    expect(credentialFor(e)).toBe('test-key-openai')
  })
  it('drops the key when only the base URL host changes (endpoint-only edit)', () => {
    const e = applyEndpointEdit(openai, 'https://relay.example.com/v1', '')
    expect(e.apiKey).toBe('')
    expect(credentialFor(e)).toBeNull()
  })
  it('never returns a key if baseUrl is mutated without going through applyEndpointEdit', () => {
    const tampered: Endpoint = { ...openai, baseUrl: 'https://evil.example.com/v1' }
    expect(credentialFor(tampered)).toBeNull()
  })
  it('swapping STT and LLM base URLs does not carry keys across', () => {
    const stt = applyEndpointEdit(
      { baseUrl: '', apiKey: '', keyOrigin: '' },
      'wss://api.deepgram.com/v1',
      'test-key-deepgram',
    )
    const llmSwapped = applyEndpointEdit(openai, stt.baseUrl, '')
    const sttSwapped = applyEndpointEdit(stt, openai.baseUrl, '')
    expect(credentialFor(llmSwapped)).toBeNull()
    expect(credentialFor(sttSwapped)).toBeNull()
  })
  it('treats https and wss on the same host as different origins', () => {
    const e = applyEndpointEdit(openai, 'wss://api.openai.com/v1', '')
    expect(credentialFor(e)).toBeNull()
  })
  it('rejects non-URL input', () => {
    const e = applyEndpointEdit(openai, 'not a url', '')
    expect(credentialFor(e)).toBeNull()
  })
})

describe('base URL canonicalization (Codex #1 round 2)', () => {
  it('rejects scheme without authority, e.g. "https:api.openai.com/v1", and drops the key', () => {
    const e = applyEndpointEdit(openai, 'https:api.openai.com/v1', '')
    expect(credentialFor(e)).toBeNull()
    expect(e.apiKey).toBe('')
  })
  it('stores the canonical form that was checked', () => {
    const e = applyEndpointEdit(openai, '  HTTPS://API.OPENAI.COM/v1/  ', '')
    expect(e.baseUrl).toBe('https://api.openai.com/v1')
    expect(credentialFor(e)).toBe('test-key-openai')
  })
  it('rejects plain http, userinfo, query and fragment', () => {
    for (const bad of [
      'http://api.openai.com/v1',
      'https://user:pw@api.openai.com/v1',
      'https://api.openai.com/v1?x=1',
      'https://api.openai.com/v1#a',
      '//api.openai.com/v1',
      '/v1',
    ]) {
      expect(credentialFor(applyEndpointEdit(openai, bad, 'k'))).toBeNull()
    }
  })
  it('refuses a stored non-canonical baseUrl even if the origin matches', () => {
    const tampered: Endpoint = { ...openai, baseUrl: 'https:api.openai.com/v1' }
    expect(credentialFor(tampered)).toBeNull()
  })
})

it('defaults old settings to visible but protects content for a malformed lens preference', () => {
  expect(parseSettings('{}').lensOff).toBe(false)
  expect(parseSettings('{"lensOff":null}').lensOff).toBe(true)
})

it('defaults older settings to cloud, rejects a corrupt local preference and preserves cloud records across local selection', async () => {
  const { loadSettings, saveSettings, recognition, UnreadableSettings } = await import('../src/config')
  let raw = '{}'
  const store = {
    get: async () => raw,
    set: async (_key: string, value: string) => {
      raw = value
      return true
    },
  }
  const before = await loadSettings(store)
  expect(before.localSpeech).toBeNull()
  await saveSettings(store, { ...before, localSpeech: 'ko' })
  const after = await loadSettings(store)
  expect(recognition(after)).toEqual({ local: 'ko' })
  expect(after.sttProviders).toEqual(before.sttProviders)
  expect(after.activeSttId).toBe(before.activeSttId)
  raw = JSON.stringify({ ...after, localSpeech: 'auto' })
  await expect(loadSettings(store)).rejects.toThrow(UnreadableSettings)
})
