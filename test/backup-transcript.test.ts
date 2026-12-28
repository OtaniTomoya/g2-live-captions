import { expect, it } from 'vitest'
import { projectTranscript, readTranscript } from '../src/backup-transcript'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import type { SegmentRow } from '../src/db'
import { session } from './helpers/lifecycle'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const person = { id: crypto.randomUUID(), name: '合成話者' }
const source = session(crypto.randomUUID())
const row = {
  ...source,
  endedAt: 123,
  participants: [person],
  state: { ...source.state, prepNote: '予定の秘密', summary: '内部要約' },
  peopleLinks: { [person.id]: '人物へのリンク' },
}
const line: SegmentRow = {
  sessionId: row.id,
  id: 4,
  at: 100.25,
  text: '原文',
  editedText: '訂正',
  participantId: person.id,
  speaker: 'other',
  source: 'tab',
  joinedToPrevious: true,
}
it('retains speaker edits and tab boundaries without recovery or calendar context', () => {
  const future = { ...line, extra: '未定義の属性' }
  const encoded = JSON.stringify(projectTranscript(row, [future], settings))
  for (const word of ['予定の秘密', '内部要約', '人物へのリンク', '未定義の属性', row.id])
    expect(encoded).not.toContain(word)
  const restored = readTranscript(JSON.parse(encoded), settings)
  expect(restored.participants).toEqual([person])
  const { sessionId, ...portable } = line
  expect(restored.segments).toEqual([portable])
  expect(projectTranscript(row, [], settings).segments).toEqual([])
})
it('rejects ambiguous references or mixed sessions', () => {
  for (const rows of [
    [line, line],
    [{ ...line, sessionId: 'other' }],
    [{ ...line, participantId: crypto.randomUUID() }],
  ])
    expect(() => projectTranscript(row, rows, settings)).toThrow()
  expect(() => projectTranscript({ ...row, endedAt: null }, [], settings)).toThrow()
  expect(() => projectTranscript({ ...row, participants: [person, person] }, [], settings)).toThrow()
})
it('rejects secrets on read and write', () => {
  const local = structuredClone(settings)
  local.llmProviders[0]!.endpoint.apiKey = '合成話者'
  const valid = projectTranscript(row, [line], settings)
  expect(() => readTranscript(valid, local)).toThrow('invalid transcript backup')
  expect(() => readTranscript({ ...valid, meeting: '合成予定' }, settings)).toThrow()
  for (const field of ['text', 'editedText'])
    expect(() => projectTranscript(row, [{ ...line, [field]: 'Bearer test-only' }], settings)).toThrow()
})
it.each(['original', 'replacement', 'interleaved', 'invisible'])(
  'rejects a credential reconstructed from %s speech',
  (kind) => {
    const local = structuredClone(settings)
    local.llmProviders[0]!.endpoint.apiKey = 'syntheticvalue'
    const first = {
      ...line,
      text: kind === 'replacement' ? '原文' : 'synthetic',
      editedText: kind === 'original' ? '修正後' : 'synthetic',
      source: undefined,
    }
    const second = {
      ...line,
      id: 6,
      text: kind === 'invisible' ? '\u200bvalue' : 'value',
      editedText: undefined,
      source: undefined,
    }
    const middle = kind === 'interleaved' ? [{ ...line, id: 5, text: 'タブ' }] : []
    expect(() => projectTranscript(row, [first, ...middle, second], local)).toThrow('invalid transcript backup')
  },
)
it.each(['text', 'editedText'])('detects invisible joiners in %s', (field) => {
  const local = structuredClone(settings)
  local.llmProviders[0]!.endpoint.apiKey = 'syntheticvalue'
  expect(() =>
    projectTranscript(
      row,
      [
        { ...line, [field]: 'synthetic' },
        { ...line, id: 5, [field]: '\u034Fvalue' },
      ],
      local,
    ),
  ).toThrow()
})
it('distinguishes ordinary prose from short Basic credentials and stored keys', () => {
  const text = 'Basic English'
  expect(projectTranscript(row, [{ ...line, text }], settings).segments[0]?.text).toBe(text)
  for (const value of ['Authorization: Basic abc', 'Basic dTpw', 'Token ' + 'x'.repeat(16), 'x'.repeat(36)])
    expect(() => projectTranscript(row, [{ ...line, text: value }], settings)).toThrow()
  const local = structuredClone(settings)
  local.llmProviders[0]!.endpoint.apiKey = text
  expect(() => projectTranscript(row, [{ ...line, text }], local)).toThrow()
})
