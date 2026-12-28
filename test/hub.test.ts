import { expect, it, vi } from 'vitest'
import { parseSettings, saveSettings } from '../src/config'
import { hubLayout, pagePayload } from '../src/glasses/layout'
import { hubClock, visibleTools } from '../src/lifecycle/hub'

it('keeps a usable, stable tool order after a settings migration', () => {
  const h = parseSettings(JSON.stringify({ hub: { tools: ['tasks', 'unknown', 'tasks', 'record', 'translate'] } })).hub
  expect(visibleTools(h, false)).toEqual(['tasks', 'record'])
  expect(visibleTools(h, true)).toEqual(['tasks', 'record', 'translate'])
  expect(visibleTools({ ...h, tools: ['translate'] }, false)).toEqual(['record'])
  expect(parseSettings('').hub.style).toBe('modes')
})
it('formats midnight, noon and both date orders', () => {
  const h = parseSettings('').hub
  expect(hubClock(new Date(2026, 11, 7, 0, 5), h)).toContain('12/07　00:05')
  expect(hubClock(new Date(2026, 11, 7, 12, 5), { ...h, hour12: true, dayFirst: true })).toContain('07/12　午後0:05')
  expect(hubClock(new Date(2026, 11, 7, 0, 5), { ...h, hour12: true })).toContain('午前0:05')
})
it.each(['plain', 'text', 'cards'] as const)('keeps %s controls within the lens', (style) => {
  const boxes = hubLayout(style).boxes
  expect(boxes.filter((b) => b.kind === 'text' && b.capture)).toHaveLength(1)
  expect(boxes.length).toBeLessThanOrEqual(8)
  for (const b of boxes) {
    expect(b.x + b.w).toBeLessThanOrEqual(576)
    expect(b.y + b.h).toBeLessThanOrEqual(288)
  }
})

it('omits default tool IDs but persists custom selections', async () => {
  let raw = ''
  const store = {
    get: async () => raw,
    set: async (_: string, value: string) => {
      raw = value
      return true
    },
  }
  const settings = parseSettings('')
  await saveSettings(store, settings)
  expect(JSON.parse(raw).hub.tools).toBeUndefined()
  expect(parseSettings(raw).hub).toEqual(settings.hub)
  expect(settings.hub.tools).not.toContain('vault')
  settings.hub.tools.push('vault')
  await saveSettings(store, settings)
  expect(parseSettings(raw).hub.tools).toEqual(settings.hub.tools)
  settings.hub.tools = ['tasks']
  await saveSettings(store, settings)
  expect(parseSettings(raw).hub.tools).toEqual(['tasks'])
})
it('sets a visible border on each card', () => {
  const cards = pagePayload(hubLayout('cards'), {}).textObject.filter((b) => b.borderWidth)
  expect(cards.map((b) => b.borderColor)).toEqual([15, 15, 15])
})

it('takes the current device time zone on each clock refresh', () => {
  const h = parseSettings('').hub
  const date = new Date('2026-01-01T00:05:00Z')
  const Format = Intl.DateTimeFormat
  let timeZone = 'Asia/Tokyo'
  vi.stubGlobal('Intl', {
    ...Intl,
    DateTimeFormat: class extends Format {
      constructor(locale: string, options: Intl.DateTimeFormatOptions) {
        super(locale, { ...options, timeZone })
      }
    },
  })
  try {
    expect(hubClock(date, h)).toBe('01/01　09:05')
    timeZone = 'America/Los_Angeles'
    expect(hubClock(date, h)).toBe('12/31　16:05')
  } finally {
    vi.unstubAllGlobals()
  }
})
