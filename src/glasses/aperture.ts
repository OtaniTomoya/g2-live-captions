import type { CueType } from '../modes'
import { APERTURE_SIZE, ICON_SIZE } from './layout'

/**
 * Own lens bitmaps, drawn in code from simple shapes (SPEC §5.2; nothing copied).
 *
 * Pixel format for `updateImageRawData` (device-verify, SPEC §15): raw Gray8, one byte per pixel,
 * row-major, top-left first, length = width × height, 0 = off … 255 = full green. The host
 * converts to the lens's 4-bit gray (SDK README "grayscale bytes"; simulator 0.9.2 "SDK raw
 * Gray8"). `encodeImage` is the only place that knows this format.
 */

export interface Bitmap {
  readonly w: number
  readonly h: number
  /** Brightness 0–255 per pixel, row-major. */
  readonly px: Uint8Array
}

export const ON = 255

function blank(w: number, h: number): Bitmap {
  return { w, h, px: new Uint8Array(w * h) }
}

/** Sets every pixel whose centre satisfies `inside(x, y)` (pixel-centre coordinates). */
function paint(b: Bitmap, inside: (x: number, y: number) => boolean, level = ON): void {
  for (let y = 0; y < b.h; y++) {
    for (let x = 0; x < b.w; x++) if (inside(x + 0.5, y + 0.5)) b.px[y * b.w + x] = level
  }
}

const dist = (x: number, y: number, cx: number, cy: number): number => Math.hypot(x - cx, y - cy)

function ring(b: Bitmap, cx: number, cy: number, r: number, t: number): void {
  paint(b, (x, y) => Math.abs(dist(x, y, cx, cy) - r) <= t / 2)
}
function disk(b: Bitmap, cx: number, cy: number, r: number): void {
  paint(b, (x, y) => dist(x, y, cx, cy) <= r)
}
function segDist(x: number, y: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = x1 - x0
  const dy = y1 - y0
  const len2 = dx * dx + dy * dy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / len2))
  return Math.hypot(x - (x0 + t * dx), y - (y0 + t * dy))
}
function line(b: Bitmap, x0: number, y0: number, x1: number, y1: number, t: number): void {
  paint(b, (x, y) => segDist(x, y, x0, y0, x1, y1) <= t / 2)
}
function rect(b: Bitmap, x0: number, y0: number, x1: number, y1: number): void {
  paint(b, (x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1)
}
/** Arc of a ring from angle a0 to a1 (radians, 0 = right, clockwise on screen). */
function arc(b: Bitmap, cx: number, cy: number, r: number, t: number, a0: number, a1: number): void {
  paint(b, (x, y) => {
    if (Math.abs(dist(x, y, cx, cy) - r) > t / 2) return false
    let a = Math.atan2(y - cy, x - cx)
    while (a < a0) a += 2 * Math.PI
    return a <= a1
  })
}

export type ApertureState = 'speech' | 'silent' | 'noInput' | 'paused'
/** Frames of the turning aperture while speech is heard (renderer steps ≤ 4/s, SPEC §5.6). */
export const SPEECH_FRAMES = 4

/** Open aperture: outer ring, 6 blades around an opening; `turn` rotates the blades. */
function openAperture(turn: number): Bitmap {
  const s = APERTURE_SIZE
  const b = blank(s, s)
  const c = s / 2
  const R = c - 2
  ring(b, c, c, R, 2)
  const open = 5
  for (let i = 0; i < 6; i++) {
    const a = turn + (i * Math.PI) / 3
    // Blade edge: from the opening's rim, tangentially out to the ring.
    const x0 = c + open * Math.cos(a)
    const y0 = c + open * Math.sin(a)
    const x1 = c + R * Math.cos(a + Math.PI / 2.4)
    const y1 = c + R * Math.sin(a + Math.PI / 2.4)
    line(b, x0, y0, x1, y1, 1.6)
  }
  return b
}

/** Closed aperture (paused): ring with the 6 blades meeting in the centre. */
function closedAperture(): Bitmap {
  const s = APERTURE_SIZE
  const b = blank(s, s)
  const c = s / 2
  const R = c - 2
  ring(b, c, c, R, 2)
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3
    line(b, c, c, c + R * Math.cos(a + Math.PI / 2.4), c + R * Math.sin(a + Math.PI / 2.4), 1.6)
  }
  disk(b, c, c, 2.5)
  return b
}

/** No input: solid circle (SPEC §5.7, I-003). */
function solidAperture(): Bitmap {
  const s = APERTURE_SIZE
  const b = blank(s, s)
  disk(b, s / 2, s / 2, s / 2 - 2)
  return b
}

export function apertureBitmap(state: ApertureState, frame = 0): Bitmap {
  switch (state) {
    case 'speech':
      return openAperture((((frame % SPEECH_FRAMES) + SPEECH_FRAMES) % SPEECH_FRAMES) * (Math.PI / 3 / SPEECH_FRAMES))
    case 'silent':
      return openAperture(0)
    case 'noInput':
      return solidAperture()
    case 'paused':
      return closedAperture()
  }
}

/** All-off bitmap (hides the aperture while a cue icon replaces it, or the icon slot). */
export function emptyBitmap(w: number, h: number): Bitmap {
  return blank(w, h)
}

export type IconKind = CueType | 'action'
export const ICON_KINDS: readonly IconKind[] = [
  'answer',
  'followUp',
  'explain',
  'named',
  'factCheck',
  'share',
  'advice',
  'recap',
  'fallacy',
  'action',
]

/** 24×24 cue icons, one per cue type plus quick actions (SPEC §5.2 image 2). */
export function iconBitmap(kind: IconKind): Bitmap {
  const s = ICON_SIZE
  const b = blank(s, s)
  const c = s / 2
  switch (kind) {
    case 'answer': // speech bubble with two text lines
      rect(b, 2, 3, 21, 4)
      rect(b, 2, 15, 21, 16)
      rect(b, 2, 3, 3, 16)
      rect(b, 20, 3, 21, 16)
      line(b, 6, 16, 5, 21, 1.8)
      line(b, 5, 21, 11, 16, 1.8)
      rect(b, 6, 7.5, 17, 8.5)
      rect(b, 6, 11, 14, 12)
      break
    case 'followUp': // question mark
      arc(b, c, 8, 5, 2.4, Math.PI, 2.6 * Math.PI)
      line(b, c + 1.5, 12.5, c, 15, 2.4)
      disk(b, c, 20, 1.8)
      break
    case 'named':
      ring(b, c, 7, 4, 2)
      line(b, 4, 21, 6, 15, 2)
      line(b, 6, 15, 18, 15, 2)
      line(b, 18, 15, 20, 21, 2)
      break
    case 'explain': // i in a circle
      ring(b, c, c, 10.5, 1.8)
      disk(b, c, 7, 1.6)
      rect(b, c - 1, 10, c + 1, 18)
      break
    case 'factCheck': // tick in a circle
      ring(b, c, c, 10.5, 1.8)
      line(b, 7, 12.5, 10.5, 16, 2.2)
      line(b, 10.5, 16, 17, 8, 2.2)
      break
    case 'share': // light bulb
      ring(b, c, 9, 6.5, 1.8)
      rect(b, 9, 16, 15, 17)
      rect(b, 9.5, 19, 14.5, 20)
      line(b, c, 21.5, c, 22, 1.5)
      break
    case 'advice': // arrow in a circle
      ring(b, c, c, 10.5, 1.8)
      line(b, 6.5, c, 17, c, 2)
      line(b, 13, 8, 17.5, c, 2)
      line(b, 13, 16, 17.5, c, 2)
      break
    case 'recap': // bulleted lines
      for (const y of [6, 12, 18]) {
        disk(b, 4, y, 1.8)
        rect(b, 8, y - 1, 21, y + 1)
      }
      break
    case 'fallacy': // exclamation in a triangle
      line(b, c, 2.5, 2, 21, 1.8)
      line(b, c, 2.5, 22, 21, 1.8)
      line(b, 2, 21, 22, 21, 1.8)
      rect(b, c - 1, 8.5, c + 1, 15)
      disk(b, c, 18, 1.3)
      break
    case 'action': // square brackets with a dot (requested result)
      rect(b, 3, 3, 5, 21)
      rect(b, 3, 3, 8, 5)
      rect(b, 3, 19, 8, 21)
      rect(b, 19, 3, 21, 21)
      rect(b, 16, 3, 21, 5)
      rect(b, 16, 19, 21, 21)
      disk(b, c, c, 2.5)
      break
  }
  return b
}

/** SDK image payload (raw Gray8). The single place that encodes the pixel format. */
export function encodeImage(b: Bitmap): number[] {
  return Array.from(b.px)
}

const conditions = new Map<string, Bitmap>()
export function weatherBitmap(icon?: import('../weather').Condition): Bitmap {
  const k = icon ?? 'empty'
  const cached = conditions.get(k)
  if (cached) return cached
  const b = blank(24, 24)
  if (icon === 'sun') {
    ring(b, 12, 12, 5, 2)
    for (let i = 0; i < 8; i++) {
      const x = Math.cos((i * Math.PI) / 4),
        y = Math.sin((i * Math.PI) / 4)
      line(b, 12 + 8 * x, 12 + 8 * y, 12 + 10 * x, 12 + 10 * y, 2)
    }
  } else if (icon === 'moon') {
    paint(b, (x, y) => dist(x, y, 12, 12) < 10 && dist(x, y, 16, 8) > 8)
  } else if (icon === 'fog') {
    for (const y of [6, 12, 18]) line(b, 3, y, 21, y, 2)
  } else if (icon) {
    if (icon === 'partly') ring(b, 17, 7, 5, 2)
    const y = icon === 'cloud' || icon === 'partly' ? 15 : 10
    disk(b, 6, y, 4.5)
    disk(b, 12, y - 3, 6)
    disk(b, 18, y, 4.5)
    rect(b, 6, y, 18, y + 4)
    if (icon === 'rain') for (const x of [6, 13, 20]) line(b, x, 17, x - 2, 21, 2)
    if (icon === 'snow') for (const x of [5, 12, 19]) disk(b, x, 19, 2)
    if (icon === 'storm') {
      line(b, 13, 16, 9, 19, 2)
      line(b, 9, 19, 15, 19, 2)
      line(b, 15, 19, 11, 22, 2)
    }
  }
  conditions.set(k, b)
  return b
}

export const agentBitmap = (() => {
  const b = blank(ICON_SIZE, ICON_SIZE)
  disk(b, 12, 3, 2)
  rect(b, 11, 4, 12, 6)
  rect(b, 3, 7, 20, 21)
  paint(b, (x, y) => x >= 5 && x < 19 && y >= 9 && y < 20, 0)
  disk(b, 8.5, 13, 1.7)
  disk(b, 15.5, 13, 1.7)
  rect(b, 9, 17, 15, 18)
  rect(b, 0, 12, 1, 16)
  rect(b, 22, 12, 23, 16)
  return b
})()
