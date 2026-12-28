import type { Settings } from './config'
import { type AppDB, correction, type SessionRow } from './db'
import { textProblem } from './files'
import { unsafeTranscript } from './glasses/text'
import { isCaptionsOnly, type Mode } from './modes'
import { epoch } from './notes'
import { type Result, TaskExpired } from './tasks'

export const keyWarning = 'キーを含む可能性があります。秘密情報を取り除いてください。'
export function transcriptInput(body: string, settings: Settings) {
  if (body.length > 200000 || Array.from(body).length > 100000)
    return { error: '本文は10万文字以内にしてください。' } as const
  if (unsafeTranscript(body, settings)) return { error: keyWarning } as const
  const problem = textProblem(body)
  if (problem) return { error: problem } as const
  const lines = body
    .replaceAll('\t', ' ')
    .split(/\r\n|[\r\n\u2028\u2029]/u)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length > 5000) return { error: '空行を除いて5,000行以内にしてください。' } as const
  for (const [i, text] of lines.entries()) {
    if (!correction.safeParse(text).success)
      return {
        error: `空行を除く${i + 1}行目を確認してください。各行は空白以外の文字を含む2,000文字以内にしてください。`,
      } as const
  }
  return { lines } as const
}

export function importTranscript(
  db: AppDB,
  generation: string,
  mode: Mode,
  body: string,
  getSettings: () => Settings,
  active: () => boolean,
  speechContext: readonly import('./stt/hosted-tags').SpeechContext[] = [],
): Promise<Result> {
  const settings = getSettings()
  if (
    speechContext.length > 5000 ||
    speechContext.some((item) => unsafeTranscript(item.label + ' ' + item.text, settings))
  )
    return Promise.resolve('changed')
  const input = transcriptInput(body, settings)
  if (settings.privateMode || !input.lines?.length || isCaptionsOnly(mode) || mode.noSave)
    return Promise.resolve('changed')
  const lines = input.lines
  return db.transaction(
    'rw',
    [db.sessions, db.segments, db.modes, db.deletion, db.noteEpoch],
    async (): Promise<Result> => {
      if ((await db.deletion.count()) || (await epoch(db)) !== generation) return 'changed'
      const current = await db.modes.get(mode.id)
      if (!current || current.name !== mode.name || current.noSave) return 'changed'
      if (settings !== getSettings() || !active()) return 'expired'
      const at = Date.now()
      const id = crypto.randomUUID()
      const session: SessionRow = {
        id,
        modeId: mode.id,
        modeName: mode.name,
        imported: 'text',
        ...(speechContext.length && { speechContext }),
        startedAt: at,
        endedAt: at,
        lastActiveAt: at,
        gaps: [],
        llmCalls: 0,
        costUsd: 0,
        state: {
          ai: { showSupport: false, showMinutes: false },
          cueState: 'off',
          cuePausedUntil: null,
          summary: '',
          summarizedThrough: 0,
          recordingDesired: false,
          lastRecapAt: null,
          prepNote: '',
        },
      }
      await db.sessions.add(session)
      await db.segments.bulkAdd(lines.map((text) => ({ sessionId: id, at, text, speaker: 'unknown' as const })))
      if (settings !== getSettings() || !active()) throw new TaskExpired()
      return 'saved'
    },
  )
}
