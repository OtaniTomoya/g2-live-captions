import type { AppDB } from './db'
import { BUILTIN_MODES, CUE_TYPES, type Mode } from './modes'

// Match two distinct kinds of evidence. Repeating the topic alone is not enough.
const fits = [
  {
    id: 'lecture',
    topic: /講義|講演|授業|セミナー|\b(?:lecture|seminar|lesson)\b/,
    detail: /教科書|スライド|受講|課題|期末試験|教材|\b(?:textbook|slides|assignment|syllabus)\b/,
    reason: '授業や講演では、用語の説明や定期的なまとめが役立ちます。',
  },
  {
    id: 'conversation',
    topic: /会議|打ち合わせ|ミーティング|定例会|\bmeeting\b/,
    detail: /議題|進捗|担当者|期限|決定事項|\b(?:agenda|deadline|action items?)\b/,
    reason: '打ち合わせでは、質問への回答や話を深める質問案を確認できます。',
  },
  {
    id: 'debate',
    topic: /討論|論題|ディベート|賛成側|反対側|\b(?:debate|motion)\b/,
    detail: /反論|根拠|論拠|主張|\b(?:rebuttal|counterargument|argument)\b/,
    reason: '討論では、主張の根拠や論理の飛躍を確認できます。',
  },
  {
    id: 'listening',
    topic: /相談したい|相談があ|相談に乗|\b(?:confide|need advice)\b/,
    detail: /悩んで|困って|話を聞いて|\b(?:struggling|worried|just listen)\b/,
    reason: '相談を聞くときは、ヒントを少なくして相手の話に集中できます。',
  },
]

export function classifyMode(lines: string[]) {
  const text = lines
    .map((line) => line.slice(0, 512))
    .join('\n')
    .normalize('NFKC')
    .toLowerCase()
  const matches = fits.filter((fit) => fit.topic.test(text) && fit.detail.test(text))
  return matches.length === 1 ? matches[0]?.id : undefined
}

export function suggestedPreset(id: string | undefined, modes: readonly Mode[]) {
  const preset = BUILTIN_MODES.find((m) => m.id === id)
  const mode = modes.find((m) => m.id === id)
  if (
    !preset ||
    !mode?.builtin ||
    mode.noSave ||
    mode.name !== preset.name ||
    mode.purpose !== preset.purpose ||
    mode.recapIntervalMin !== preset.recapIntervalMin ||
    mode.silencePrompt !== preset.silencePrompt ||
    CUE_TYPES.some((type) => mode.cueTypes[type] !== preset.cueTypes[type])
  )
    return
  return fits.find((fit) => fit.id === mode.id)
}

export function suggestedMode(db: AppDB, id: string) {
  return db.transaction('r', db.deletion, db.sessions, db.segments, async () => {
    if (await db.deletion.get('all')) return
    const session = await db.sessions.get(id)
    if (!session || session.endedAt === null || session.saveIncomplete) return
    const rows = await db.segments.where('sessionId').equals(id).reverse().limit(100).toArray()
    const match = classifyMode(rows.map((row) => row.editedText ?? row.text))
    return match === session.modeId ? undefined : match
  })
}
