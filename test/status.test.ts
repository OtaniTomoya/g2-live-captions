import { describe, expect, it } from 'vitest'
import { pickStatus, report, type StatusBoard } from '../src/status'

describe('status arbitration', () => {
  it('keeps an STT error visible while the LLM streams', () => {
    let b: StatusBoard = {}
    b = report(b, 'stt', { severity: 'error', text: '認識: 接続できません' })
    b = report(b, 'llm', { severity: 'info', text: 'AI: 回答中' })
    expect(pickStatus(b)?.source).toBe('stt')
  })
  it('error clears only when the same source reports again', () => {
    let b: StatusBoard = report({}, 'stt', { severity: 'error', text: 'x' })
    b = report(b, 'llm', null)
    expect(pickStatus(b)?.source).toBe('stt')
    b = report(b, 'stt', { severity: 'info', text: '● 認識中' })
    expect(pickStatus(b)?.status.severity).toBe('info')
  })
  it('mic beats stt at equal severity', () => {
    let b: StatusBoard = report({}, 'stt', { severity: 'error', text: 'a' })
    b = report(b, 'mic', { severity: 'error', text: 'b' })
    expect(pickStatus(b)?.source).toBe('mic')
  })
  it('ranks display warnings below settings and above storage warnings in either arrival order', () => {
    const display = { severity: 'warn', text: STATUS_TEXT.lensWriteFailed } as const
    const settings = { severity: 'warn', text: STATUS_TEXT.settingsMissing } as const
    const db = { severity: 'warn', text: STATUS_TEXT.lastSaveIncomplete } as const
    expect(pickStatus({ display, settings })?.source).toBe('settings')
    expect(pickStatus({ settings, display })?.source).toBe('settings')
    expect(pickStatus({ db, display })?.source).toBe('display')
    expect(pickStatus({ display, db })?.source).toBe('display')
    expect(pickStatus({ display, db: { severity: 'error', text: STATUS_TEXT.saveFailed } })?.source).toBe('db')
  })
  it('empty board shows nothing', () => {
    expect(pickStatus({})).toBeNull()
  })
})

import { getAdvW, getTextWidth } from '@evenrealities/pretext'
import { statusInnerWidth } from '../src/glasses/layout'
import { STATUS_TEXT } from '../src/status'

describe('status texts fit one status line at the narrowest width', () => {
  it.each([STATUS_TEXT.listening, STATUS_TEXT.connecting, STATUS_TEXT.llmAnswering])(
    'keeps %s readable alongside a permanent omission',
    (text) => {
      const status = pickStatus({ stt: { severity: 'info', text } }, true)?.status
      const expected = `${text}　▲ 一部保存できず`
      expect(status).toEqual({ text: expected, severity: 'warn' })
      expect(getTextWidth(expected)).toBeLessThanOrEqual(statusInnerWidth('narrow'))
      for (const ch of expected) expect(getAdvW(ch.codePointAt(0)!)).toBeGreaterThan(0)
    },
  )

  for (const [name, text] of Object.entries(STATUS_TEXT)) {
    it(`${name}: "${text}"`, () => {
      expect(getTextWidth(text)).toBeLessThanOrEqual(statusInnerWidth('narrow'))
      // every glyph must exist in the firmware font (missing glyphs are silently dropped)
      for (const ch of text) expect(getAdvW(ch.codePointAt(0)!), `glyph ${ch}`).toBeGreaterThan(0)
    })
  }
})

describe('micOff wording matches the resume gesture (SPEC §5.4, §5.8)', () => {
  it('the paused screen resumes by CLICK (タップ), so micOff says タップ, never 長押し', () => {
    expect(STATUS_TEXT.micOff).toBe('■ マイク停止中 タップで再開')
    expect(STATUS_TEXT.micOff).not.toContain('長押し')
  })
  it('sttService is distinct from the network reconnecting text', () => {
    expect(STATUS_TEXT.sttService).toBe('▲ 音声認識サービス障害')
    expect(STATUS_TEXT.sttService).not.toBe(STATUS_TEXT.reconnecting)
  })
})
