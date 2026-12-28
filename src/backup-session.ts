import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { projectHistory, readHistory } from './backup-history'
import { projectTranscript, readTranscript } from './backup-transcript'
import { containsStoredKey, type Settings } from './config'
import { type Folder, folderKey, type sessionDetail, validSessionTitle } from './db'
import { isCaptionsOnly, MODE_NAME_MAX, TRANSLATE_ID } from './modes'

const title = z.string().min(1).refine(validSessionTitle)
const folder = z.strictObject({ id: z.uuid(), name: title })
const ids = z.array(z.int().positive()).refine((arr) => arr.length === new Set(arr).size)
const marks = z.strictObject({
  出来事: ids.optional(),
  アイデア: ids.optional(),
  ブックマーク: ids.optional(),
  cue: ids.optional(),
})
const count = z.int().nonnegative()
const info = z.strictObject({
  id: z.uuid(),
  modeId: z.string().min(1).max(64),
  modeName: z.string().min(1).max(MODE_NAME_MAX),
  title: title.optional(),
  suggestedTitle: title.optional(),
  hideAutoTitle: z.boolean().optional(),
  folderId: z.uuid().optional(),
  mergeId: z.uuid().optional(),
  imported: z.literal('text').optional(),
  speakersReviewed: z.boolean().optional(),
  speakerRecapPending: z.literal(true).optional(),
  startedAt: z.number(),
  endedAt: z.number(),
  lastActiveAt: z.number(),
  gaps: z.array(z.strictObject({ from: z.number(), to: z.number() })),
  marks: marks.optional(),
  ringNotes: z.array(z.string()).max(50).optional(),
  speechContext: z.array(z.strictObject({ at: z.number(), label: z.string(), text: z.string() })).optional(),
  endMinutesLimited: z.boolean().optional(),
  saveIncomplete: z.boolean().optional(),
  llmCalls: count,
  costUsd: z.number().nonnegative().nullable(),
  estimate: z
    .strictObject({ subtotal: z.number().nonnegative(), priced: count, end: z.boolean().optional() })
    .optional(),
  processing: z.enum(['done', 'stopped']).optional(),
  previousSharing: z.enum(['skipped', 'uncertain', 'acknowledged']).optional(),
  postCalls: count.optional(),
})
const format = z.strictObject({ version: z.literal(1), info, speech: z.unknown(), history: z.unknown() })
function invalid(): never {
  throw Error('invalid saved conversation')
}

export function readFolders(value: unknown, settings: Settings) {
  const parsed = z.array(folder).safeParse(value)
  if (!parsed.success) invalid()
  const names = new Set<string>()
  const folders = new Map<string, Folder>()
  for (const { id, name } of parsed.data) {
    const key = folderKey(name)
    if (
      !key ||
      names.has(key) ||
      folders.has(id) ||
      containsStoredKey(id, settings) ||
      backupCredential(name, settings)
    )
      invalid()
    names.add(key)
    folders.set(id, { id, name, key })
  }
  return folders
}
export function projectFolders(rows: readonly Folder[], settings: Settings) {
  const result = rows.map(({ id, name }) => ({ id, name }))
  readFolders(result, settings)
  return result
}

export function readConversation(value: unknown, folders: ReadonlyMap<string, Folder>, settings: Settings) {
  const parsed = format.safeParse(value)
  if (!parsed.success) invalid()
  const { info: s } = parsed.data
  if ((s.folderId && !folders.has(s.folderId)) || isCaptionsOnly({ id: s.modeId }) || s.modeId === TRANSLATE_ID)
    invalid()
  JSON.stringify(s, (key, item: unknown) => {
    if (
      typeof item === 'string' &&
      (['id', 'folderId', 'mergeId', 'modeId'].includes(key) && z.uuid().safeParse(item).success
        ? containsStoredKey(item, settings)
        : backupCredential(item, settings))
    )
      invalid()
    return item
  })
  const speech = readTranscript(parsed.data.speech, settings)
  const history = readHistory(parsed.data.history, speech, settings)
  const lines = new Set(speech.segments.map((r) => r.id))
  const cues = new Set(history.cues.map((r) => r.id))
  for (const [kind, marked] of Object.entries(s.marks ?? {})) {
    if (marked?.some((id) => !(kind === 'cue' ? cues : lines).has(id))) invalid()
  }
  return { version: 1 as const, info: s, speech, history }
}

export function projectConversation(
  detail: NonNullable<Awaited<ReturnType<typeof sessionDetail>>>,
  folders: ReadonlyMap<string, Folder>,
  settings: Settings,
) {
  const { session: s, segments, cues, minutes, recap } = detail
  const speech = projectTranscript(s, segments, settings)
  const history = projectHistory(s, speech, cues, minutes, recap, settings)
  const data = {
    version: 1,
    info: {
      id: s.id,
      modeId: s.modeId,
      modeName: s.modeName,
      title: s.title,
      suggestedTitle: s.post?.title,
      hideAutoTitle: s.hideAutoTitle,
      folderId: s.folderId,
      mergeId: s.mergeId,
      imported: s.imported,
      speakersReviewed: s.speakersReviewed,
      speakerRecapPending: s.speakerRecapPending,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      lastActiveAt: s.lastActiveAt,
      gaps: s.gaps,
      marks: s.marks,
      ringNotes: s.ringNotes,
      speechContext: s.speechContext,
      endMinutesLimited: s.endMinutesLimited,
      saveIncomplete: s.saveIncomplete,
      llmCalls: s.llmCalls,
      costUsd: s.costUsd,
      estimate: s.estimate && { subtotal: s.estimate.subtotal, priced: s.estimate.priced, end: s.estimate.end },
      processing: s.post && (s.post.phase === 'done' ? 'done' : 'stopped'),
      previousSharing: s.post?.memory?.state ?? s.previousSharing,
      postCalls: s.post?.spent ?? s.postCalls,
    },
    speech,
    history,
  }
  return readConversation(data, folders, settings)
}
