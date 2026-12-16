import { validateEvenHubPageContainer } from '@evenrealities/even_hub_sdk'
import { describe, expect, it } from 'vitest'
import type { Width } from '../src/config'
import {
  APERTURE_X,
  type Box,
  CAPTION_LINES,
  captionInnerWidth,
  captionsLayout,
  clampContent,
  clampListItem,
  createPayload,
  cueInnerWidth,
  endConfirmLayout,
  hintLayout,
  LIMITS,
  menuLayout,
  type PageLayout,
  pagedLayout,
  pagePayload,
  pausedLayout,
  rebuildContents,
  rebuildPayload,
  SCREEN,
  sessionLayout,
  startLayout,
  translateLayout,
  translateStartLayout,
  utf8Bytes,
  WIDTHS,
} from '../src/glasses/layout'

function allLayouts(): PageLayout[] {
  const out: PageLayout[] = [
    startLayout(),
    hintLayout(),
    pausedLayout(),
    endConfirmLayout(),
    pagedLayout('history'),
    pagedLayout('prepNote'),
    menuLayout(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']),
    menuLayout(['a', 'b', 'c', 'd', 'e'], 'lensMenu'),
    translateLayout(),
    translateStartLayout(),
  ]
  for (const w of WIDTHS) out.push(captionsLayout(w))
  for (const cueWidth of WIDTHS)
    for (const bodyLines of [1, 2, 3])
      for (const statusWidth of WIDTHS)
        for (const strip of [true, false])
          for (const captionWidth of WIDTHS)
            out.push(
              sessionLayout({ cueWidth, bodyLines, statusWidth, strip, captionWidth }),
              sessionLayout({ cueWidth, bodyLines, statusWidth, strip, captionWidth, portraitId: '1' }),
            )
  return out
}

const overlap = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

describe('layout', () => {
  const layouts = allLayouts()

  it('every box stays inside the 576x288 canvas', () => {
    for (const l of layouts)
      for (const b of l.boxes) {
        expect(b.x, `${l.screen} ${b.role}`).toBeGreaterThanOrEqual(0)
        expect(b.y).toBeGreaterThanOrEqual(0)
        expect(b.x + b.w, `${l.screen} ${b.role}`).toBeLessThanOrEqual(SCREEN.width)
        expect(b.y + b.h, `${l.screen} ${b.role}`).toBeLessThanOrEqual(SCREEN.height)
      }
  })

  it('boxes never overlap', () => {
    for (const l of layouts)
      for (let i = 0; i < l.boxes.length; i++)
        for (let j = i + 1; j < l.boxes.length; j++) {
          const a = l.boxes[i] as Box
          const b = l.boxes[j] as Box
          expect(overlap(a, b), `${l.screen}: ${a.role} vs ${b.role}`).toBe(false)
        }
  })

  it('exactly one event-capture container and container counts within limits', () => {
    for (const l of layouts) {
      const p = pagePayload(l, {})
      const captures = [...p.textObject, ...p.listObject].filter((c) => c.isEventCapture === 1)
      expect(captures, l.screen).toHaveLength(1)
      expect(p.textObject.length).toBeLessThanOrEqual(LIMITS.text)
      expect(p.imageObject.length).toBeLessThanOrEqual(LIMITS.image)
      expect(p.containerTotalNum).toBe(p.textObject.length + p.imageObject.length + p.listObject.length)
      expect(p.containerTotalNum).toBeLessThanOrEqual(LIMITS.total)
      expect(p.containerTotalNum).toBeGreaterThanOrEqual(1)
    }
  })

  it('image containers are within the SDK size range', () => {
    for (const l of layouts)
      for (const b of l.boxes)
        if (b.kind === 'image') {
          expect(b.w).toBeGreaterThanOrEqual(LIMITS.imageMinW)
          expect(b.w).toBeLessThanOrEqual(LIMITS.imageMaxW)
          expect(b.h).toBeGreaterThanOrEqual(LIMITS.imageMinH)
          expect(b.h).toBeLessThanOrEqual(LIMITS.imageMaxH)
        }
  })

  it('payloads pass the SDK validation (zOrderIndex on all, unique; brightness 0..4)', () => {
    for (const l of layouts) {
      expect(validateEvenHubPageContainer(createPayload(l, {})), l.screen).toEqual({ valid: true })
      expect(validateEvenHubPageContainer(rebuildPayload(l, {})), l.screen).toEqual({ valid: true })
      const ids = l.boxes.map((b) => b.z)
      expect(new Set(ids).size).toBe(ids.length)
    }
  })

  it('container ids and names are unique per page', () => {
    for (const l of layouts) {
      const p = pagePayload(l, {})
      const all = [...p.textObject, ...p.imageObject, ...p.listObject]
      expect(new Set(all.map((c) => c.containerID)).size).toBe(all.length)
      expect(new Set(all.map((c) => c.containerName)).size).toBe(all.length)
    }
  })

  it('cue text never reaches the aperture column; widths grow narrow < medium < wide', () => {
    for (const w of WIDTHS) {
      const l = sessionLayout({ cueWidth: w, bodyLines: 3, statusWidth: w, strip: true, captionWidth: w })
      const cue = l.boxes.find((b) => b.role === 'cue') as Box
      expect(cue.x + cue.w).toBeLessThanOrEqual(APERTURE_X)
    }
    expect(cueInnerWidth('narrow')).toBeLessThan(cueInnerWidth('medium'))
    expect(cueInnerWidth('medium')).toBeLessThan(cueInnerWidth('wide'))
    expect(captionInnerWidth('wide')).toBe(568)
  })

  it('session: 1–3 body lines + trigger, status at y=135, strip 3 lines at y=180; bodyLines clamped', () => {
    const l = sessionLayout({
      cueWidth: 'medium',
      bodyLines: 9,
      statusWidth: 'narrow',
      strip: true,
      captionWidth: 'wide',
    })
    const box = (r: string) => l.boxes.find((b) => b.role === r) as Box & { lines?: number }
    expect(box('cue').lines).toBe(3)
    expect(box('trigger').lines).toBe(1)
    expect(box('status').y).toBe(135)
    expect(box('strip').y).toBe(180)
    expect(box('strip').lines).toBe(3)
    expect(
      sessionLayout({
        cueWidth: 'wide',
        bodyLines: 0,
        statusWidth: 'wide',
        strip: false,
        captionWidth: 'wide',
      }).boxes.some((b) => b.role === 'strip'),
    ).toBe(false)
  })

  it('captions-only shows 9 lines', () => {
    const l = captionsLayout('wide')
    const cap = l.boxes.find((b) => b.role === 'captions') as Box & { lines: number }
    expect(cap.lines).toBe(CAPTION_LINES)
  })

  it('layout key changes with geometry and list items only', () => {
    const o = {
      cueWidth: 'narrow' as Width,
      bodyLines: 2,
      statusWidth: 'wide' as Width,
      strip: true,
      captionWidth: 'wide' as Width,
    }
    expect(sessionLayout(o).key).toBe(sessionLayout({ ...o }).key)
    expect(sessionLayout(o).key).not.toBe(sessionLayout({ ...o, bodyLines: 3 }).key)
    expect(menuLayout(['a']).key).not.toBe(menuLayout(['b']).key)
  })
})

describe('char limits', () => {
  it('clampContent keeps whole lines from the requested end', () => {
    const text = ['aaaa', 'bbbb', 'cccc'].join('\n')
    expect(clampContent(text, 9, 'tail')).toBe('bbbb\ncccc')
    expect(clampContent(text, 9, 'head')).toBe('aaaa\nbbbb')
    expect(clampContent(text, 100, 'head')).toBe(text)
    expect(clampContent('あいうえお', 3, 'head')).toBe('あいう')
    expect(clampContent('あいうえお', 3, 'tail')).toBe('うえお')
    expect(clampContent('a😀b', 2, 'head')).toBe('a') // no split surrogate pair
  })

  it('rebuild payload stays ≤ 1000 chars in total, captions keep their newest lines', () => {
    const l = captionsLayout('wide')
    const long = Array.from({ length: 60 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n')
    const out = rebuildContents(l, { captions: long, status: '● 認識中' })
    const total = Object.values(out).reduce((n, s) => n + s.length, 0)
    expect(total).toBeLessThanOrEqual(LIMITS.createChars)
    expect(out.captions.endsWith(`line 59 ${'x'.repeat(30)}`)).toBe(true)
    expect(out.status).toBe('● 認識中')
    const p = pagePayload(l, { captions: long })
    const sum = p.textObject.reduce((n, t) => n + (t.content ?? '').length, 0)
    expect(sum).toBeLessThanOrEqual(LIMITS.createChars)
  })

  it('list items are cut to 63 UTF-8 bytes and at most 20 items', () => {
    const item = clampListItem('あ'.repeat(40))
    expect(utf8Bytes(item)).toBeLessThanOrEqual(LIMITS.listItemBytes)
    expect(item.length).toBe(21)
    const l = menuLayout(Array.from({ length: 30 }, (_, i) => `item ${i}`))
    const list = l.boxes.find((b) => b.kind === 'list')
    expect(list?.kind === 'list' && list.items.length).toBe(LIMITS.listItems)
  })
})
