import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Frame } from '../src/glasses/frame'
import { roleInnerWidth } from '../src/glasses/layout'
import { RingInput } from '../src/glasses/ring-input'
import { fits, sanitizeGlyphs } from '../src/glasses/text'

function editor() {
  let delivered = true
  const frames: Frame[] = []
  const review = vi.fn()
  const close = vi.fn()
  const ring = new RingInput({
    show: (frame) => frames.push(frame),
    ready: () => delivered,
    safe: (s) => !s.includes('the'),
    review,
    close,
  })
  ring.draw()
  const key = (kind: 'scrollUp' | 'click' | 'scrollDown' | 'longPress' | 'doubleClick') => ring.input({ kind })
  const hold = () => key('longPress')
  const release = () => ring.release()
  const select = () => {
    hold()
    vi.advanceTimersByTime(350)
    release()
  }
  const text = () => frames.at(-1)!.text.main!
  return {
    ring,
    frames,
    review,
    close,
    key,
    hold,
    release,
    select,
    text,
    deliver: (v: boolean) => {
      delivered = v
    },
  }
}
describe('§118 ring editor', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  it('shows the pending keys, cap and undo even without a prediction', () => {
    const e = editor()
    for (let i = 0; i < 32; i++) e.key('scrollDown')
    expect(e.text()).toContain('32/32')
    expect(e.text()).toContain('上限')
    e.key('doubleClick')
    expect(e.text()).toContain('31/32')
    e.key('scrollUp')
    expect(e.text()).toContain('下上')
  })
  it('allows a new hold at expiry without waiting for the delayed timer tick', () => {
    const e = editor()
    e.key('scrollUp')
    e.hold()
    vi.advanceTimersByTime(45200)
    e.hold()
    vi.advanceTimersByTime(500)
    e.release()
    expect(e.text()).toContain('長押しで道具を開く')
  })
  it.each([179, 180])('respects the delivery threshold at %i ms', (ms) => {
    let main = ''
    const ring = new RingInput({
      show: (f) => {
        main = f.text.main!
      },
      ready: (delay) => delay <= ms,
      safe: () => true,
      review: vi.fn(),
      close: vi.fn(),
    })
    ring.input({ kind: 'scrollUp' })
    ring.input({ kind: 'longPress' })
    ring.release()
    expect(main.includes('長押しで道具を開く')).toBe(ms === 180)
    ring.dispose()
  })
  it('spells zja after an unmatched sequence and adds punctuation before review', () => {
    const e = editor()
    for (let i = 0; i < 25; i++) e.key('scrollDown')
    expect(e.text()).toContain('候補なし')
    e.select()
    expect(e.text()).toContain('つづり')
    expect(e.frames.at(-1)?.text.status).not.toContain('単語を確定')
    e.key('scrollDown')
    e.hold()
    vi.advanceTimersByTime(7 * 700 + 350)
    e.release()
    e.key('click')
    e.select()
    e.key('scrollUp')
    e.select()
    expect(e.text()).toContain('zja')
    e.select()
    e.select()
    e.key('scrollUp')
    e.key('click')
    expect(e.text()).toContain('zja!')
    expect(e.review).not.toHaveBeenCalled()
    e.select()
    e.key('click')
    expect(e.review).toHaveBeenCalledExactlyOnceWith('zja!')
  })
  it('cancels a held letter and removes individual letters before abandoning spelling', () => {
    const e = editor()
    e.select()
    e.key('click')
    e.key('click')
    e.hold()
    e.key('doubleClick')
    e.release()
    expect(e.text()).not.toContain('つづり j')
    e.select()
    expect(e.text()).toContain('つづり j')
    e.key('doubleClick')
    expect(e.text()).not.toContain('つづり j')
    e.key('doubleClick')
    expect(e.text()).not.toContain('つづり')
    expect(e.close).not.toHaveBeenCalled()
  })
  it('stops at 400 characters and keeps review and undo available', () => {
    const e = editor()
    for (let i = 0; i < 200; i++) {
      e.key('scrollUp')
      e.select()
    }
    e.select()
    e.key('scrollUp')
    e.key('click')
    e.key('click')
    expect(e.text()).toContain('上限')
    e.key('doubleClick')
    expect(e.frames.at(-1)?.text.footer).toContain('399/400')
    e.select()
    e.key('click')
    expect(e.review).toHaveBeenCalledExactlyOnceWith('a '.repeat(199) + 'a')
  })
  it('does not step past a stalled candidate or accept an unseen release', () => {
    const e = editor()
    e.key('scrollUp')
    e.hold()
    e.deliver(false)
    const prior = e.text()
    vi.advanceTimersByTime(3000)
    expect(e.text()).toBe(prior)
    e.release()
    e.deliver(true)
    e.release()
    e.key('doubleClick')
    expect(e.close).not.toHaveBeenCalled()
    e.key('doubleClick')
    expect(e.close).toHaveBeenCalledOnce()
    expect(e.review).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('waits for the new highlighted choice to arrive, even when the preceding choice was visible', () => {
    const e = editor()
    e.key('scrollUp')
    e.hold()
    const first = e.text()
    vi.advanceTimersByTime(900)
    expect(e.text()).not.toBe(first)
    e.deliver(false)
    e.release()
    expect(e.text()).toContain('2/')
    e.deliver(true)
    e.select()
    e.select()
    e.key('click')
    expect(e.review).toHaveBeenCalledExactlyOnceWith('i')
  })
  it('rejects a late release even if a suspended timer has not run', () => {
    const e = editor()
    e.key('scrollUp')
    e.hold()
    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 46001)
    try {
      e.release()
    } finally {
      clock.mockRestore()
    }
    expect(e.text()).toContain('1/')
    expect(vi.getTimerCount()).toBe(0)
  })
  it('treats a lost release as cancellation and clears timers on disposal', () => {
    const e = editor()
    e.key('scrollUp')
    e.hold()
    vi.advanceTimersByTime(46000)
    expect(vi.getTimerCount()).toBe(0)
    e.release()
    e.hold()
    e.ring.dispose()
    const n = e.frames.length
    vi.advanceTimersByTime(50000)
    e.release()
    expect(e.frames).toHaveLength(n)
    expect(e.review).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('keeps every held frame legible and filters unsafe predictions before drawing', () => {
    const e = editor()
    e.key('scrollDown')
    e.key('scrollUp')
    e.key('scrollUp')
    e.hold()
    vi.advanceTimersByTime(45000)
    expect(e.frames.length).toBeGreaterThan(5)
    for (const frame of e.frames) {
      expect(frame.positionRequired).toBe(true)
      for (const role of ['main', 'footer', 'status'] as const) {
        const s = frame.text[role]!
        expect(s).not.toContain('the')
        expect(sanitizeGlyphs(s)).toBe(s)
        const lines = s.split('\n')
        expect(lines.length).toBeLessThanOrEqual(role === 'main' ? 7 : 1)
        for (const line of lines) expect(fits(line, roleInnerWidth(frame.layout, role))).toBe(true)
      }
    }
  })
})
describe('§118 large candidate sets', () => {
  it('can resume a long hold after timeout without selecting, even on a slow lens', () => {
    vi.useFakeTimers()
    try {
      const review = vi.fn()
      let shown = Date.now()
      let main = ''
      const ring = new RingInput({
        show: (f) => {
          shown = Date.now()
          main = f.text.main!
        },
        ready: (ms) => Date.now() - shown >= 1000 + ms,
        safe: () => true,
        review,
        close: vi.fn(),
      })
      const wait = () => vi.advanceTimersByTime(1800)
      const press = () => ring.input({ kind: 'longPress' })
      ring.draw()
      wait()
      ring.input({ kind: 'scrollUp' })
      wait()
      ring.input({ kind: 'scrollUp' })
      wait()
      press()
      vi.advanceTimersByTime(46000)
      ring.release()
      expect(review).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      wait()
      press()
      for (let i = 0; i < 220 && !main.includes('37/'); i++) vi.advanceTimersByTime(100)
      expect(main).toContain('37/')
      vi.advanceTimersByTime(1300)
      ring.release()
      wait()
      press()
      vi.advanceTimersByTime(1300)
      ring.release()
      wait()
      ring.input({ kind: 'click' })
      expect(review).toHaveBeenCalledExactlyOnceWith('ia')
      ring.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
