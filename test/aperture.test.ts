import { describe, expect, it } from 'vitest'
import {
  type ApertureState,
  apertureBitmap,
  type Bitmap,
  emptyBitmap,
  encodeImage,
  ICON_KINDS,
  iconBitmap,
  SPEECH_FRAMES,
} from '../src/glasses/aperture'
import { APERTURE_SIZE, ICON_SIZE } from '../src/glasses/layout'
import { CUE_TYPES } from '../src/modes'

const lit = (b: Bitmap) => b.px.reduce((n, v) => n + (v > 0 ? 1 : 0), 0)
const key = (b: Bitmap) => Array.from(b.px).join(',')

describe('aperture bitmaps (SPEC §5.2, §5.7)', () => {
  const states: ApertureState[] = ['speech', 'silent', 'noInput', 'paused']

  it('28x28, values 0..255, visible, all states distinct', () => {
    const keys = new Set<string>()
    for (const s of states) {
      const b = apertureBitmap(s)
      expect(b.w).toBe(APERTURE_SIZE)
      expect(b.h).toBe(APERTURE_SIZE)
      expect(b.px.length).toBe(APERTURE_SIZE * APERTURE_SIZE)
      expect(lit(b)).toBeGreaterThan(40)
      keys.add(key(b))
    }
    // speech frame 0 = silent pose; still 4 distinct states with the turned frame
    keys.add(key(apertureBitmap('speech', 1)))
    expect(keys.size).toBeGreaterThanOrEqual(4)
  })

  it('no-input is a solid circle (most pixels lit)', () => {
    expect(lit(apertureBitmap('noInput'))).toBeGreaterThan(lit(apertureBitmap('silent')) * 1.5)
    expect(lit(apertureBitmap('noInput'))).toBeGreaterThan(APERTURE_SIZE * APERTURE_SIZE * 0.5)
  })

  it('speech turns through distinct frames and wraps', () => {
    const frames = Array.from({ length: SPEECH_FRAMES }, (_, i) => key(apertureBitmap('speech', i)))
    expect(new Set(frames).size).toBe(SPEECH_FRAMES)
    expect(key(apertureBitmap('speech', SPEECH_FRAMES))).toBe(frames[0])
    expect(key(apertureBitmap('speech', -1))).toBe(frames[SPEECH_FRAMES - 1])
  })
})

describe('cue icons', () => {
  it('one 24x24 icon per cue type plus quick action, all distinct and visible', () => {
    for (const t of CUE_TYPES) expect(ICON_KINDS).toContain(t)
    const keys = new Set<string>()
    for (const k of ICON_KINDS) {
      const b = iconBitmap(k)
      expect(b.w).toBe(ICON_SIZE)
      expect(b.h).toBe(ICON_SIZE)
      expect(lit(b), k).toBeGreaterThan(30)
      expect(lit(b), k).toBeLessThan(ICON_SIZE * ICON_SIZE * 0.7)
      keys.add(key(b))
    }
    expect(keys.size).toBe(ICON_KINDS.length)
  })
})

describe('encodeImage (raw Gray8)', () => {
  it('one byte per pixel, row-major, 0..255', () => {
    const b = emptyBitmap(20, 20)
    b.px[21] = 255
    const data = encodeImage(b)
    expect(data).toHaveLength(400)
    expect(data[21]).toBe(255)
    expect(data.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)).toBe(true)
  })
})
