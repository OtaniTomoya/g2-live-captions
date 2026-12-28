import { expect, it } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { driveOutline, driveUpdate } from '../src/drive-doc'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const session = { id: 'synthetic-session', endedAt: 123, transcriptRevision: 3 }
const rows = [{ id: 1, sessionId: session.id, at: 1, speaker: 'unknown' as const, text: '非公開の原文' }]
const sources = [{ id: 1, start: 0, quote: '非公開' }]
const recap = {
  sessionId: session.id,
  revision: 3,
  count: 1,
  points: [
    { kind: 'action' as const, text: '確認', sources },
    { kind: 'key' as const, text: '日本語😀', sources },
    { kind: 'key' as const, text: '二行\n目', sources },
  ],
}
it('uses UTF-16 ranges for every list in reverse order and excludes source material', () => {
  const outline = driveOutline(settings, session, recap, rows)!
  const result = driveUpdate(outline, 'revision', 2, 'tab')
  expect(result.writeControl).toEqual({ requiredRevisionId: 'revision' })
  expect(JSON.stringify(result)).not.toContain('非公開')
  expect(JSON.stringify(result)).not.toContain(session.id)
  const first = result.requests[0]!
  if (!('insertText' in first)) throw Error()
  const { text } = first.insertText
  expect(text).toBe('会話の要約（AIの提案）\n要点\n日本語😀\n二行 目\n行動の候補\n確認')
  const lists = result.requests.flatMap((r) => ('createParagraphBullets' in r ? [r.createParagraphBullets] : []))
  expect(lists.map((b) => b.bulletPreset)).toEqual(['BULLET_CHECKBOX', 'BULLET_DISC_CIRCLE_SQUARE'])
  expect(lists.map(({ range }) => text.slice(range.startIndex - 1, range.endIndex - 1))).toEqual([
    '確認',
    '日本語😀\n二行 目',
  ])
  expect(driveUpdate(outline, 'revision', 100, 'tab').requests[0]).toEqual({
    deleteContentRange: { range: { tabId: 'tab', startIndex: 1, endIndex: 99 } },
  })
  expect(() => driveUpdate(outline, '', 2, 'tab')).toThrow()
})
it('refuses stale, private, incomplete or ungrounded material', () => {
  expect(driveOutline({ ...settings, privateMode: true }, session, recap, rows)).toBeUndefined()
  expect(driveOutline(settings, { ...session, endedAt: null }, recap, rows)).toBeUndefined()
  expect(driveOutline(settings, session, { ...recap, revision: 4 }, rows)).toBeUndefined()
  expect(driveOutline(settings, session, { ...recap, incomplete: true }, rows)).toBeUndefined()
  expect(driveOutline(settings, session, recap, [{ ...rows[0]!, source: 'tab' }])).toBeUndefined()
  expect(driveOutline(settings, session, recap, [{ ...rows[0]!, editedText: '変更' }])).toBeUndefined()
  for (const text of ['sk-proj-synthetic123456', '富士\u202e山', '\ue012', '']) {
    expect(driveOutline(settings, session, { ...recap, points: [{ ...recap.points[0]!, text }] }, rows)).toBeUndefined()
  }
})

it('uses the original quote boundaries, including leading whitespace', () => {
  const evidence = { ...recap, points: [{ ...recap.points[0]!, sources: [{ id: 1, start: 0, quote: ' 非公開 ' }] }] }
  expect(driveOutline(settings, session, evidence, [{ ...rows[0]!, text: ' 非公開 の原文' }])).toHaveLength(1)
  expect(driveOutline(settings, session, evidence, rows)).toBeUndefined()
})

it('requires all distinct source rows including uncited browser audio', () => {
  const two = { ...recap, count: 2 }
  const second = { ...rows[0]!, id: 2 }
  expect(driveOutline(settings, session, two, [...rows, second])).toBeDefined()
  expect(driveOutline(settings, session, two, [...rows, { ...second, source: 'tab' }])).toBeUndefined()
  expect(driveOutline(settings, session, two, rows)).toBeUndefined()
  expect(driveOutline(settings, session, two, [...rows, ...rows])).toBeUndefined()
  const { id, ...missing } = second
  expect(driveOutline(settings, session, two, [...rows, missing])).toBeUndefined()
})
