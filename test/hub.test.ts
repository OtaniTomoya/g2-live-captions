import { expect, it } from 'vitest'
import { parseSettings } from '../src/config'
import { hubLayout } from '../src/glasses/layout'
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
  expect(hubClock(new Date(2026, 11, 7, 12, 5), { ...h, hour12: true, dayFirst: true })).toContain('07/12　午後12:05')
  expect(hubClock(new Date(2026, 11, 7, 0, 5), { ...h, hour12: true })).toContain('午前12:05')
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
