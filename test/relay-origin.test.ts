import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  AGENT_ORIGINS,
  ARCHIVE_WORKERS,
  AUDIENCE_WORKERS,
  allowedSearx,
  BROWSER_WORKERS,
  browserSocketUrl,
  CALENDAR_WORKERS,
  extensionSocketUrl,
  isAllowedOrigin,
  networkWhitelist,
  PHOTO_WORKERS,
  presenterSocketUrl,
  REMINDER_WORKERS,
  SCRIPT_WORKERS,
  SEARXNG_ORIGINS,
  SLIDE_WORKERS,
  SPEECH_SERVERS,
} from '../src/providers'

const browser = BROWSER_WORKERS as Set<string>
const site = 'https://browser.invalid'
const socket = 'wss://browser.invalid/browser'
const others = [
  SPEECH_SERVERS,
  CALENDAR_WORKERS,
  REMINDER_WORKERS,
  AUDIENCE_WORKERS,
  SCRIPT_WORKERS,
  ARCHIVE_WORKERS,
  PHOTO_WORKERS,
  SLIDE_WORKERS,
  ...Object.values(AGENT_ORIGINS),
  SEARXNG_ORIGINS,
]
beforeEach(() => {
  const groups = [browser, ...others] as Set<string>[]
  const saved = groups.map((group) => [...group])
  for (const group of groups) group.clear()
  return () => {
    groups.forEach((group, index) => {
      group.clear()
      for (const origin of saved[index] ?? []) group.add(origin)
    })
  }
})
afterEach(() => {
  vi.unstubAllGlobals()
})
it('keeps a dedicated browser relay out of provider records and the public build', () => {
  expect(extensionSocketUrl()).toBeUndefined()
  expect(browserSocketUrl()).toBeUndefined()
  const baseline = networkWhitelist()
  browser.add(site)
  expect(extensionSocketUrl()).toBe(socket)
  expect(networkWhitelist()).toEqual([...baseline, new URL(socket).origin].sort())
  expect(isAllowedOrigin(site, 'llm')).toBe(false)
  expect(isAllowedOrigin(new URL(socket).origin, 'stt')).toBe(false)
  vi.stubGlobal('origin', site)
  expect(browserSocketUrl()).toBeUndefined()
  vi.stubGlobal('origin', 'https://app.invalid')
  expect(browserSocketUrl()).toBe(socket)
  browser.add('https://second.invalid')
  expect(browserSocketUrl()).toBeUndefined()
  expect(extensionSocketUrl()).toBeUndefined()
})
it.each([
  'https://api.openai.com',
  'https://api.deepgram.com',
  'https://www.googleapis.com',
  'https://api.open-meteo.com',
  'https://huggingface.co',
  'http://example.invalid',
  'https://127.0.0.1',
  'https://name.localhost',
  site + ':8080',
  site + '/path',
  site + '?q=1',
  site + '#fragment',
  site + '.',
  'https://*.invalid',
  'https://name@browser.invalid',
])('rejects %s', (value) => {
  browser.add(value)
  expect(extensionSocketUrl()).toBeUndefined()
})
it.each(others.map((_, i) => i))('refuses overlapping private service %d', (i) => {
  browser.add(site)
  const group = others[i]! as Set<string>
  group.add(site)
  expect(extensionSocketUrl()).toBeUndefined()
  expect(allowedSearx(site)).toBe(false)
  expect(presenterSocketUrl()).toBeUndefined()
})
it('does not reserve a sibling hostname by mistake', () => {
  browser.add(site)
  const slides = SLIDE_WORKERS as Set<string>
  const sibling = 'https://slides.browser.invalid'
  slides.add(sibling)
  try {
    expect(extensionSocketUrl()).toBe(socket)
    expect(presenterSocketUrl()).toBe('wss://slides.browser.invalid/slides')
  } finally {
    slides.delete(sibling)
  }
})
it.each(['https://browser.invalid:8443', 'https://browser.invalid.'])(
  'blocks same-host private variants %s',
  (value) => {
    browser.add(site)
    const set = SEARXNG_ORIGINS as Set<string>
    set.add(value)
    try {
      expect(extensionSocketUrl()).toBeUndefined()
    } finally {
      set.delete(value)
    }
  },
)
