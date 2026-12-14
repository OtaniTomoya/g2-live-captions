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
  it('empty board shows nothing', () => {
    expect(pickStatus({})).toBeNull()
  })
})
