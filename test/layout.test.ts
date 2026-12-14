import { describe, expect, it } from 'vitest'
import { AI, CAPTION, REGIONS, SCREEN, STATUS, maxLines } from '../src/glasses/layout'

describe('layout', () => {
  it('stays inside the 576x288 canvas', () => {
    for (const r of REGIONS) {
      expect(r.x + r.width).toBeLessThanOrEqual(SCREEN.width)
      expect(r.y + r.height).toBeLessThanOrEqual(SCREEN.height)
    }
  })
  it('has exactly one input-capturing container', () => {
    expect(REGIONS.filter((r) => r.captureInput)).toHaveLength(1)
  })
  it('regions do not overlap', () => {
    expect(CAPTION.y + CAPTION.height).toBeLessThanOrEqual(STATUS.y)
    expect(STATUS.y + STATUS.height).toBeLessThanOrEqual(AI.y)
  })
  it('fits 5 caption lines, 1 status line and 3+ AI lines', () => {
    expect(maxLines(CAPTION)).toBeGreaterThanOrEqual(5)
    expect(maxLines(AI)).toBeGreaterThanOrEqual(3)
    expect(maxLines(STATUS)).toBe(1)
  })
})
