import { describe, expect, it } from 'vitest'
import appJson from '../app.json'
import { canonicalBaseUrl } from '../src/config'
import { isAllowedOrigin, LLM_PRESETS, STT_PRESETS, WHITELIST } from '../src/providers'

const app = appJson as { permissions: { name: string; whitelist?: string[] }[] }

describe('whitelist', () => {
  it('app.json network whitelist equals the preset origins exactly', () => {
    const wl = app.permissions.find((p) => p.name === 'network')?.whitelist ?? []
    expect([...wl].sort()).toEqual(WHITELIST)
  })
  it('every preset base URL is canonical and on its kind’s whitelist', () => {
    for (const p of LLM_PRESETS) {
      expect(canonicalBaseUrl(p.baseUrl)).toBe(p.baseUrl)
      expect(isAllowedOrigin(new URL(p.baseUrl).origin, 'llm')).toBe(true)
      expect(p.baseUrl.startsWith('https://')).toBe(true)
    }
    for (const p of STT_PRESETS) {
      expect(canonicalBaseUrl(p.baseUrl)).toBe(p.baseUrl)
      expect(isAllowedOrigin(new URL(p.baseUrl).origin, 'stt')).toBe(true)
    }
  })
  it('LLM and STT origins do not cross', () => {
    expect(isAllowedOrigin('wss://api.deepgram.com', 'llm')).toBe(false)
    expect(isAllowedOrigin('https://api.openai.com', 'stt')).toBe(false)
  })
  it('reserves calendar origins outside the AI and speech lists', () => {
    for (const value of ['https://www.googleapis.com', 'https://oauth2.googleapis.com']) {
      expect(WHITELIST).toContain(value)
      expect(isAllowedOrigin(value, 'llm')).toBe(false)
      expect(isAllowedOrigin(value, 'stt')).toBe(false)
    }
  })
})

it('keeps permission descriptions within the Even Hub packaging limit', () => {
  for (const permission of appJson.permissions) expect(permission.desc.length).toBeLessThanOrEqual(300)
})
