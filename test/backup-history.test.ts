import { expect, it } from 'vitest'
import { projectHistory, readHistory } from '../src/backup-history'
import { projectTranscript } from '../src/backup-transcript'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import type { CueRow, MinuteRow } from '../src/db'
import type { Recap } from '../src/recap'
import { session } from './helpers/lifecycle'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const sessionId = crypto.randomUUID()
const row = { ...session(sessionId), endedAt: 300, transcriptRevision: 2 }
const speech = projectTranscript(
  row,
  [{ id: 10, sessionId, at: 100, text: '古い発話', editedText: '🌸提出する', speaker: 'self' }],
  settings,
)
const sources = [{ id: 10, start: 2, quote: '提出する' }]
const minute: MinuteRow = {
  id: 1,
  sessionId,
  kind: 'todo',
  text: '提出',
  answer: '',
  at: 110,
  status: 'dismissedDone',
  accepted: { revision: 2, sources },
}
const cue: CueRow = {
  id: 1,
  sessionId,
  kind: 'action',
  at: 110,
  label: '回答',
  text: '提出',
  trigger: '要点',
  quiet: false,
}
const saved: Recap = {
  sessionId,
  revision: 2,
  generation: crypto.randomUUID(),
  at: 120,
  count: 1,
  style: '標準',
  template: { id: 'general', version: 1, name: '概要' },
  points: [{ kind: 'action', text: '提出', sources }],
}
it('round trips current quotes and converted todos, without local routing ids', () => {
  const data = projectHistory(row, speech, [cue], [minute], saved, settings)
  const encoded = JSON.stringify(data)
  expect(encoded).not.toContain(sessionId)
  expect(encoded).not.toContain(saved.generation)
  expect(readHistory(JSON.parse(encoded), speech, settings)).toEqual(data)
  expect(data.minutes[0]?.status).toBe('dismissedDone')
})
it('keeps older accepted quotes but never treats them as current', () => {
  const accepted = { revision: 1, sources: [{ id: 10, start: 0, quote: '古い発話' }] }
  const old = projectHistory(row, speech, [], [{ ...minute, accepted }], undefined, settings)
  expect(old.minutes[0]?.accepted).toEqual(accepted)
  for (const revision of [2, 3])
    expect(() =>
      readHistory(
        { ...old, revision: 2, minutes: [{ ...old.minutes[0], accepted: { ...accepted, revision } }] },
        speech,
        settings,
      ),
    ).toThrow()
})
it('rejects stale or broken recaps, duplicate rows, foreign references and credentials', () => {
  for (const bad of [
    { ...saved, revision: 1 },
    { ...saved, count: 2 },
    { ...saved, sessionId: 'different' },
    { ...saved, terms: [{ turn: 1, evidence: 2, before: '提出', after: '合成' }] },
  ])
    expect(() => projectHistory(row, speech, [], [], bad, settings)).toThrow()
  for (const ref of [
    { id: 12, start: 2, quote: '提出する' },
    { id: 10, start: 1, quote: '提出する' },
  ])
    expect(() =>
      projectHistory(row, speech, [], [{ ...minute, accepted: { revision: 2, sources: [ref] } }], undefined, settings),
    ).toThrow()
  for (const rows of [[cue, cue], [{ ...cue, code: 'Bearer synthetic' }]])
    expect(() => projectHistory(row, speech, rows, [], undefined, settings)).toThrow()
})
it('only allows a single character citation when it covers the whole current utterance', () => {
  const refs = [{ id: 10, start: 2, quote: '提' }]
  const accepted = { revision: 2, sources: refs }
  expect(() => projectHistory(row, speech, [], [{ ...minute, accepted }], undefined, settings)).toThrow()
  expect(() =>
    projectHistory(row, speech, [], [], { ...saved, points: [{ ...saved.points[0]!, sources: refs }] }, settings),
  ).toThrow()
  const single = projectTranscript(row, [{ id: 10, sessionId, at: 0, speaker: 'self', text: '提' }], settings)
  refs[0]!.start = 0
  expect(projectHistory(row, single, [], [{ ...minute, accepted }], undefined, settings).minutes).toHaveLength(1)
})
it('checks the same term constraints as the editor, including unique targets', () => {
  const term = { turn: 2, evidence: 3, before: '東京', after: '大阪' }
  const apply = (text: string, terms = [term]) => {
    const content = projectTranscript(
      row,
      ['🌸提出する', text, '大阪へ\u034f\u034f'].map((text, i) => ({
        text,
        id: i + 10,
        sessionId,
        at: i,
        speaker: 'self' as const,
      })),
      settings,
    )
    return projectHistory(row, content, [], [], { ...saved, count: 3, terms }, settings)
  }
  expect(apply('東京へ').recap?.terms).toEqual([term])
  expect(() => apply('東京から東京へ')).toThrow()
  expect(() => apply('東京へ', [term, term])).toThrow()
  const invisible = '\u034f\u034f'
  expect(() => apply('東京へ', [{ ...term, after: invisible }])).toThrow()
  expect(() => apply(invisible + 'へ', [{ ...term, before: invisible }])).toThrow()
  expect(() => apply('12へ', [{ ...term, before: '12' }])).toThrow()
  expect(() => apply('東京へ', [{ ...term, after: '東京' }])).toThrow()
})
