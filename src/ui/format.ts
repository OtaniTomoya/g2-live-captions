import {
  type CueRow,
  type MinuteKind,
  type Participant,
  partialEstimate,
  participantLabel,
  type SegmentRow,
  type SessionRow,
  type Speaker,
  type UsageRow,
} from '../db'
import type { Recap } from '../recap'

/** Pure formatting for the phone UI (session detail, export, live view). */

export const SAVE_INCOMPLETE_NOTICE = '会話の一部を保存できませんでした。保存待ちの上限を超えた部分は元に戻りません。'

export function endMinutesNotice(session: { readonly saveIncomplete?: boolean }): string {
  const limit = '終了時に議事録に追加できるのは、直近3,000字までです。'
  return session.saveIncomplete ? limit : `${limit}対象から外れた発言は文字起こしで確認できます。`
}

export const SPEAKER_LABEL: Readonly<Record<Speaker, string>> = { self: '自分', other: '相手', unknown: '相手' }

/** unknown is shown as other (SPEC §5.5). */
const who = (s: Speaker): 'self' | 'other' => (s === 'self' ? 'self' : 'other')

export interface Turn {
  readonly timedParagraphs?: boolean
  readonly label?: string
  readonly speaker: 'self' | 'other'
  readonly at: number
  /** One entry per paragraph. */
  readonly paragraphs: readonly string[]
}

/** A turn's paragraph breaks after this many chars at a sentence end, or after a 30 s pause. */
export const PARAGRAPH_CHARS = 160
const PARAGRAPH_GAP_MS = 30_000

/** I-152: one turn per speaker change; long turns split into paragraphs. */
export function toTurns(segments: readonly Pick<SegmentRow, 'at' | 'text' | 'speaker'>[]): Turn[] {
  const out: { speaker: 'self' | 'other'; at: number; paragraphs: string[]; lastAt: number }[] = []
  for (const s of segments) {
    const text = s.text.trim()
    if (text === '') continue
    const sp = who(s.speaker)
    const cur = out.at(-1)
    if (!cur || cur.speaker !== sp) {
      out.push({ speaker: sp, at: s.at, paragraphs: [text], lastAt: s.at })
      continue
    }
    const last = cur.paragraphs.at(-1) ?? ''
    if (last.length >= PARAGRAPH_CHARS || s.at - cur.lastAt >= PARAGRAPH_GAP_MS) cur.paragraphs.push(text)
    else cur.paragraphs[cur.paragraphs.length - 1] = joinText(last, text)
    cur.lastAt = s.at
  }
  return out.map(({ speaker, at, paragraphs }) => ({ speaker, at, paragraphs }))
}

export type Gap = { readonly from: number; readonly to: number }
export type TranscriptItem = ({ readonly kind: 'turn' } & Turn) | ({ readonly kind: 'gap' } & Gap)

/**
 * Saved transcript (session detail, export): turns, cut at every recording gap that falls between
 * two kept segments, with the gap itself as an item (SPEC §10, §11). A segment at or after a gap's
 * `to` comes after it.
 */
export function transcriptItems(
  segments: readonly Pick<SegmentRow, 'at' | 'text' | 'speaker' | 'editedText' | 'participantId' | 'source'>[],
  gaps: readonly Gap[],
  people: readonly Participant[] = [],
): TranscriptItem[] {
  const kept = segments.map((s) => ({ ...s, text: s.editedText ?? s.text })).filter((s) => s.text.trim())
  const order = [...gaps].filter((g) => g.to > g.from).sort((a, b) => a.from - b.from)
  const out: TranscriptItem[] = []
  let chunk: typeof kept = []
  const flush = () => {
    const first = chunk[0]
    if (!first) return
    if (!first.participantId && first.speaker === 'unknown' && chunk.length > 1) {
      out.push({
        kind: 'turn',
        speaker: 'other',
        at: first.at,
        label: '話者不明（同一人物とは限りません）',
        timedParagraphs: true,
        paragraphs: chunk.map((row) => fmtTime(row.at) + '　' + row.text.trim()),
      })
      chunk = []
      return
    }
    const who = participantLabel(people, first.participantId) ?? (first.speaker === 'unknown' ? '話者不明' : undefined)
    const label = first.source === 'tab' ? 'タブ・' + (who ?? '相手') : who
    for (const t of toTurns(chunk)) out.push({ kind: 'turn', ...t, ...(label ? { label } : {}) })
    chunk = []
  }
  let gi = 0
  for (const s of kept) {
    while (gi < order.length && (order[gi]?.to ?? 0) <= s.at) {
      const g = order[gi++] as Gap
      if (chunk.length > 0 || out.length > 0) {
        flush()
        out.push({ kind: 'gap', from: g.from, to: g.to })
      }
    }
    const prev = chunk.at(-1)
    if (
      prev &&
      (prev.source !== s.source ||
        prev.participantId !== s.participantId ||
        (!s.participantId &&
          (prev.speaker !== s.speaker || (s.speaker === 'unknown' && s.at - prev.at >= PARAGRAPH_GAP_MS))))
    )
      flush()
    chunk.push(s)
  }
  flush()
  return out
}

export const gapText = (g: Gap): string => `録音が途切れました（${fmtTime(g.from)}〜${fmtTime(g.to)}）`

/** Joins two segments: no space between CJK text, one space otherwise. */
function joinText(a: string, b: string): string {
  const cjk = /[　-鿿＀-￯]/
  return cjk.test(a.slice(-1)) || cjk.test(b.slice(0, 1)) ? a + b : `${a} ${b}`
}

export function fmtTime(at: number): string {
  return new Date(at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
}

export function fmtDateTime(at: number, timeZone?: string): string {
  return new Date(at).toLocaleString('ja-JP', {
    timeZone,
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function fmtDuration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 1) return '1分未満'
  if (m < 60) return `${m}分`
  return `${Math.floor(m / 60)}時間${m % 60 > 0 ? `${m % 60}分` : ''}`
}

/** mm:ss or h:mm:ss for the live timer. */
export function fmtClock(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(t / 3600)
  const mm = String(Math.floor((t % 3600) / 60)).padStart(h > 0 ? 2 : 1, '0')
  const ss = String(t % 60).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

/** I-147: LLM cost of a session (USD, BYO keys). */
export function fmtCost(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd) || usd < 0) return '確認できません'
  if (usd === 0) return '$0'
  if (usd < 0.01) return '$0.01未満'
  return `$${usd.toFixed(2)}`
}

export function fmtEstimate(row: SessionRow | UsageRow, labeled = false, count?: string) {
  const partial = partialEstimate(row)
  const usd = partial?.usd ?? row.costUsd
  const known = usd !== null && Number.isFinite(usd) && usd > 0
  const value = known ? (partial ? '判明分 ' : '') + fmtCost(usd) : '確認できません'
  const details = [!labeled && known ? '概算' : '', partial ? `不明${partial.missing}件` : '', count].filter(Boolean)
  return details.length ? `${value}（${details.join('・')}）` : value
}

export const cueTag = (c: Pick<CueRow, 'label'>): string => `［${c.label}］`

/** Plain-text export of one session (copy / share). */
/** Minutes item as the phone and export show it (SPEC §18.4). */
export interface MinuteLike {
  readonly accepted?: { revision: number }
  readonly at: number
  readonly kind: MinuteKind
  readonly text: string
  readonly answer: string
}

export const MINUTE_LABEL: Readonly<Record<MinuteKind, string>> = { topic: '話題', qa: 'Q', todo: '決定・やること' }
export const MINUTE_ANSWER_LABEL = 'A'
export const MINUTE_UNANSWERED = '（未回答）'

export const hasCueText = (cue: CueRow) => cue.text.trim().length > 0
export const ORIGINAL_AI = '文字起こしの編集前に作成した項目があります。'
export function uncitedTimes(ranges: Readonly<NonNullable<Recap['uncited']>>) {
  return ranges
    .map((r) => new Date(r.from).toLocaleString('ja-JP') + '〜' + new Date(r.to).toLocaleString('ja-JP'))
    .join('、')
}
export const earlierMinute = (s: SessionRow, m: MinuteLike) =>
  (m.accepted?.revision ?? 0) !== (s.transcriptRevision ?? 0)
export const markedMinutes = <T extends MinuteLike>(s: SessionRow, minutes: readonly T[]) =>
  minutes.map((m) => (earlierMinute(s, m) ? { ...m, text: '（編集前）' + m.text } : m))
export const EXPORT_NOTICE = '文字起こしやAIの出力には誤りが含まれる場合があります。重要な内容は確認してください。'

const importedTime = '文字起こしからの取り込み。日時は取り込み時刻です。録音の長さは不明です。'

export function sessionText(
  s: SessionRow,
  segments: readonly SegmentRow[],
  cues: readonly CueRow[],
  minutes: readonly MinuteLike[] = [],
  includeCues = false,
  recap?: Recap,
): string {
  const lines: string[] = [`${s.modeName}　${fmtDateTime(s.startedAt)}`, EXPORT_NOTICE]
  if (s.transcriptRevision && (minutes.some((m) => earlierMinute(s, m)) || (includeCues && cues.some(hasCueText))))
    lines.push(ORIGINAL_AI)
  if (s.saveIncomplete) lines.push(SAVE_INCOMPLETE_NOTICE)
  if (s.imported === 'text') lines.push(importedTime + '　AI費用: ' + fmtEstimate(s))
  else if (s.endedAt !== null) lines.push(`長さ: ${fmtDuration(s.endedAt - s.startedAt)}　AI費用: ${fmtEstimate(s)}`)
  if (recap) lines.push('', '■ 保存したAI要約', ...recapLines(recap, segments))
  lines.push('', '■ 文字起こし')
  for (const line of transcriptLines(s, segments)) lines.push(line)
  const included = cueLines(cues, includeCues)
  if (included.length) lines.push('■ キュー')
  for (const line of included) lines.push(line)
  if (s.state?.ai?.showMinutes !== false || minutes.length) {
    lines.push('', '■ 議事録')
    if (s.endMinutesLimited) lines.push(endMinutesNotice(s))
    for (const line of minuteLines(markedMinutes(s, minutes))) lines.push(line)
  }
  return `${lines.join('\n').trimEnd()}\n`
}

function transcriptLines(s: SessionRow, segments: readonly SegmentRow[]) {
  const lines: string[] = []
  const items = transcriptItems(segments, s.gaps, s.participants)
  if (items.length === 0) lines.push('（なし）')
  for (const t of items) {
    if (t.kind === 'gap') {
      lines.push(`―― ${gapText(t)} ――`, '')
      continue
    }
    lines.push(t.timedParagraphs && t.label ? t.label : `${t.label ?? SPEAKER_LABEL[t.speaker]}（${fmtTime(t.at)}）`)
    for (const p of t.paragraphs) lines.push(p)
    lines.push('')
  }
  return lines
}
function cueLines(cues: readonly CueRow[], includeCues: boolean) {
  const lines: string[] = []
  const included = includeCues ? cues.filter(hasCueText) : []
  if (included.length) {
    for (const c of included) {
      lines.push(`${fmtTime(c.at)} ${cueTag(c)}${c.text}`)
      if (c.code) lines.push(c.code)
      if (c.trigger) lines.push(`　← ${c.trigger}`)
    }
  }
  return lines
}
function minuteLines(minutes: readonly MinuteLike[]) {
  const lines: string[] = []
  if (minutes.length === 0) lines.push('（なし）')
  for (const m of minutes) {
    lines.push(`${fmtTime(m.at)} ${MINUTE_LABEL[m.kind]}: ${m.text}`)
    if (m.kind === 'qa') lines.push(`　${MINUTE_ANSWER_LABEL}: ${m.answer || MINUTE_UNANSWERED}`)
  }
  return lines
}

export function sessionDocument(
  s: SessionRow,
  segments: readonly SegmentRow[],
  cues: readonly CueRow[],
  minutes: readonly MinuteLike[],
  includeCues: boolean,
  recap?: Recap,
) {
  const title = s.modeName + '　' + fmtDateTime(s.startedAt)
  const notes = [EXPORT_NOTICE]
  if (s.transcriptRevision && (minutes.some((m) => earlierMinute(s, m)) || (includeCues && cues.some(hasCueText))))
    notes.push(ORIGINAL_AI)
  if (s.saveIncomplete) notes.push(SAVE_INCOMPLETE_NOTICE)
  if (s.imported === 'text') notes.push(importedTime + '　AI費用: ' + fmtEstimate(s))
  else if (s.endedAt !== null)
    notes.push('長さ: ' + fmtDuration(s.endedAt - s.startedAt) + '　AI費用: ' + fmtEstimate(s))
  const sections = []
  if (recap) sections.push({ id: 'recap', label: '保存したAI要約', lines: recapLines(recap, segments) })
  if (s.state?.ai?.showMinutes !== false || minutes.length) {
    if (s.endMinutesLimited) notes.push(endMinutesNotice(s))
    sections.push(
      {
        id: 'points',
        label: '要点・質疑応答',
        lines: minuteLines(markedMinutes(s, minutes).filter((m) => m.kind !== 'todo')),
      },
      {
        id: 'tasks',
        label: '決定・やること',
        lines: minuteLines(markedMinutes(s, minutes).filter((m) => m.kind === 'todo')),
      },
    )
  }
  sections.push({ id: 'transcript', label: '文字起こし', lines: transcriptLines(s, segments) })
  const included = cueLines(cues, includeCues)
  if (included.length) sections.push({ id: 'cues', label: 'キュー', lines: included })
  return { title, notes, sections }
}

export const recapLabels = {
  overview: '概要',
  key: '要点',
  decision: '決定事項',
  action: '行動の候補',
  uncertain: '未確認',
}
function recapLines(recap: Recap, segments: readonly SegmentRow[]) {
  const times = new Map(segments.map((s) => [s.id, s.at]))
  return [
    fmtDateTime(recap.at) + ' 作成',
    ...(recap.interrupted ? ['録音の中断があります。'] : []),
    ...(recap.incomplete ? [SAVE_INCOMPLETE_NOTICE] : []),
    ...(recap.uncited?.length ? ['引用がない区間（最初と最後の発言開始日時）　' + uncitedTimes(recap.uncited)] : []),
    ...recap.points.flatMap((p) => [
      recapLabels[p.kind] + '　' + p.text,
      ...p.sources.map((s) => '　' + fmtTime(times.get(s.id)!) + ' 「' + s.quote + '」'),
    ]),
  ]
}
