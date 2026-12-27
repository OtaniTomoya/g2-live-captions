import { describe, expect, it } from 'vitest'
import {
  clearCues,
  clickCue,
  composeTriggerLine,
  cueBodyText,
  cueDeadline,
  dismissCue,
  initialCueView,
  type LensCue,
  pushCue,
  QUEUE_MAX,
  renderCue,
  tickCue,
  updateCue,
} from '../src/glasses/cue-view'
import { historyText } from '../src/glasses/frame'
import { cueInnerWidth } from '../src/glasses/layout'
import { droppedText } from '../src/glasses/strings'
import { fits } from '../src/glasses/text'

const cue = (id: string, text = '短い回答です', o: Partial<LensCue> = {}): LensCue => ({
  id,
  kind: 'cue',
  type: 'answer',
  label: '回答',
  text,
  trigger: '何時ですか？',
  streaming: false,
  ...o,
})
const HOLD = 20

describe('cue view', () => {
  it('shows the first cue; trigger line under it; icon per type', () => {
    const s = pushCue(initialCueView('narrow'), cue('a'), 0, 'narrow', 'on')
    const r = renderCue(s)
    expect(r.body).toBe('短い回答です')
    expect(r.trigger).toBe('「何時ですか？」')
    expect(r.icon).toBe('answer')
    expect(r.width).toBe('narrow')
    expect(r.bodyLines).toBe(1)
    expect(r.lastPage).toBe(true)
  })

  it('quiet / paused / off cues never reach the lens', () => {
    for (const st of ['quiet', 'paused', 'off'] as const) {
      const s = pushCue(initialCueView('wide'), cue('a'), 0, 'wide', st)
      expect(s.current).toBeNull()
      expect(renderCue(s).icon).toBeNull()
    }
  })

  it('a new cue waits behind the visible one (queue max 3, oldest dropped, count shown on the next)', () => {
    let s = pushCue(initialCueView('wide'), cue('a'), 0, 'wide', 'on')
    for (const id of ['b', 'c', 'd', 'e', 'f']) s = pushCue(s, cue(id), 1, 'wide', 'on')
    expect(s.current?.cue.id).toBe('a')
    expect(s.queue.map((c) => c.id)).toEqual(['d', 'e', 'f'])
    expect(s.queue).toHaveLength(QUEUE_MAX)
    expect(s.dropped).toBe(2)
    s = clickCue(s, 2, 'wide')
    expect(s.current?.cue.id).toBe('d')
    expect(renderCue(s).trigger.startsWith(droppedText(2))).toBe(true)
    s = clickCue(s, 3, 'wide')
    expect(s.current?.cue.id).toBe('e')
    expect(renderCue(s).trigger.includes(droppedText(2))).toBe(false)
  })

  it('long cue: head-first pages with n/m; CLICK next page, CLICK on last page dismisses', () => {
    const text = 'あ'.repeat(90)
    let s = pushCue(initialCueView('narrow'), cue('a', text), 0, 'narrow', 'on')
    let r = renderCue(s)
    expect(r.width).toBe('wide')
    expect(r.trigger.startsWith('1/2 ')).toBe(true)
    expect(r.body.split('\n')).toHaveLength(3)
    expect(r.lastPage).toBe(false)
    for (const l of r.body.split('\n')) expect(fits(l, cueInnerWidth('wide'))).toBe(true)
    s = clickCue(s, 1000, 'narrow')
    r = renderCue(s)
    expect(r.trigger.startsWith('2/2 ')).toBe(true)
    expect(r.lastPage).toBe(true)
    s = clickCue(s, 2000, 'narrow')
    expect(s.current).toBeNull()
    expect(renderCue(s).body).toBe('')
  })

  it('hold: stays 20 s after the last page is shown, then the next queued cue', () => {
    let s = pushCue(initialCueView('wide'), cue('a', 'あ'.repeat(90)), 0, 'wide', 'on')
    s = pushCue(s, cue('b'), 100, 'wide', 'on')
    expect(cueDeadline(s, HOLD)).toBeNull() // last page not yet shown
    s = tickCue(s, 60_000, HOLD, 'wide')
    expect(s.current?.cue.id).toBe('a')
    s = clickCue(s, 70_000, 'wide')
    expect(cueDeadline(s, HOLD)).toBe(90_000)
    s = tickCue(s, 89_999, HOLD, 'wide')
    expect(s.current?.cue.id).toBe('a')
    s = tickCue(s, 90_000, HOLD, 'wide')
    expect(s.current?.cue.id).toBe('b')
    expect(cueDeadline(s, 5)).toBe(90_000 + 5000)
  })

  it('width is chosen once per cue and kept after dismissal (no rebuild)', () => {
    let s = pushCue(initialCueView('narrow'), cue('a', 'い'.repeat(62)), 0, 'narrow', 'on')
    expect(renderCue(s).width).toBe('medium')
    expect(renderCue(s).bodyLines).toBe(3)
    s = dismissCue(s, 1, 'narrow')
    expect(renderCue(s).width).toBe('medium')
    expect(renderCue(s).bodyLines).toBe(3)
  })

  it('quick-action results carry ［ラベル］ and stream at wide; hold starts when the stream ends', () => {
    const action = cue('q', '', { kind: 'action', label: '回答', streaming: true, trigger: '' })
    delete (action as { type?: string }).type
    let s = pushCue(initialCueView('narrow'), action, 0, 'narrow', 'on')
    let r = renderCue(s)
    expect(r.icon).toBe('action')
    expect(r.width).toBe('wide')
    expect(r.bodyLines).toBe(3)
    expect(r.body).toBe('［回答］')
    expect(cueDeadline(s, HOLD)).toBeNull()
    s = updateCue(s, 'q', 'え'.repeat(120), true, 500)
    r = renderCue(s)
    expect(r.width).toBe('wide')
    expect(r.trigger.startsWith('1/')).toBe(true)
    expect(cueDeadline(s, HOLD)).toBeNull()
    s = clickCue(s, 600, 'narrow')
    s = updateCue(s, 'q', 'え'.repeat(120), false, 700)
    expect(renderCue(s).lastPage).toBe(true)
    expect(cueDeadline(s, HOLD)).toBe(700 + HOLD * 1000)
  })

  it('updates for a queued cue are kept; unknown ids ignored', () => {
    let s = pushCue(initialCueView('wide'), cue('a'), 0, 'wide', 'on')
    s = pushCue(s, cue('b', '', { streaming: true }), 0, 'wide', 'on')
    s = updateCue(s, 'b', '完成した回答', false, 1)
    expect(s.queue[0]?.text).toBe('完成した回答')
    expect(updateCue(s, 'zzz', 'x', false, 2)).toBe(s)
  })

  it('markdown and missing glyphs never reach the lens', () => {
    const s = pushCue(initialCueView('wide'), cue('a', '**重要** ⚠ https://x.example/k'), 0, 'wide', 'on')
    expect(renderCue(s).body).toBe('重要 ?')
  })

  it('clearCues empties lens and queue', () => {
    let s = pushCue(initialCueView('wide'), cue('a'), 0, 'wide', 'on')
    s = pushCue(s, cue('b'), 0, 'wide', 'on')
    s = clearCues(s)
    expect(s.current).toBeNull()
    expect(s.queue).toEqual([])
    expect(clickCue(s, 0, 'wide')).toBe(s)
  })
})

describe('trigger text (SPEC §5.3: no URLs on the lens)', () => {
  it('trigger line drops URLs like the cue body', () => {
    expect(composeTriggerLine('', 0, 'https://x.co', 400)).toBe('')
    expect(composeTriggerLine('', 0, '見て https://x.co/a?b=1 これ', 400)).toBe('「見て これ」')
  })
  it('history entry drops URLs from the trigger', () => {
    const t = historyText({ label: '回答', text: '本文', trigger: 'www.example.com を参照' })
    expect(t).not.toMatch(/example|https?:/)
    expect(t).toContain('「を参照」')
  })
})
it('§109 hides reconstructed action links in both the current cue and history', () => {
  const c = cue('a', '本文', { kind: 'action', label: 'a.ש/x', trigger: '' })
  expect(cueBodyText(c)).toBe('［操作］本文')
  expect(historyText(c)).toBe('［操作］本文')
})

it.each(['cue', 'action'] as const)('§136 identifies agent %s without relying on a label prefix', (kind) => {
  const source = cue('agent', '内容', { kind, type: 'explain', label: '[試験] 補足' })
  const render = (value: LensCue) => renderCue(pushCue(initialCueView('wide'), value, 0, 'wide', 'on'))
  expect(render(source).icon).not.toBe('agent')
  const result = render({ ...source, agent: true })
  expect(result.icon).toBe('agent')
  expect(result.body).toContain('試験')
})

it.each([false, true])('§136 updates agent attribution after pending action, queued=%s', (queued) => {
  let s = initialCueView('wide')
  if (queued) s = pushCue(s, cue('earlier'), 0, 'wide', 'on')
  s = pushCue(s, cue('a', '確認中', { kind: 'action', streaming: true }), 1, 'wide', 'on')
  s = updateCue(s, 'a', '本文', false, 2, { agent: true, label: '[担当] 回答' })
  if (queued) s = dismissCue(s, 3, 'wide')
  expect(renderCue(s).icon).toBe('agent')
  expect(renderCue(s).body).toContain('担当')
})
