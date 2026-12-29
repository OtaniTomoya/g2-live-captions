import { z } from 'zod'
import { inboxGrant } from './chesly-inboxes'

/** Modes (SPEC §7). Own wording; nothing copied from IRIS. */

export const CUE_TYPES = [
  'answer',
  'followUp',
  'explain',
  'named',
  'factCheck',
  'share',
  'advice',
  'recap',
  'fallacy',
] as const
export type CueType = (typeof CUE_TYPES)[number]

/** History/lens label per cue type, shown as `［ラベル］` (SPEC §6 history labels). */
export const CUE_LABEL: Readonly<Record<CueType, string>> = {
  answer: '回答',
  followUp: '質問案',
  explain: '補足',
  named: '名前',
  factCheck: '訂正',
  share: '話題',
  advice: '助言',
  recap: 'まとめ',
  fallacy: '論点',
}

export const MODE_NAME_MAX = 16
export const QUICK_ACTION_MAX = 6

const cueTypesSchema = z.object(
  Object.fromEntries(CUE_TYPES.map((t) => [t, z.boolean()])) as Record<CueType, z.ZodBoolean>,
)

export const QuickActionSchema = z.object({
  id: z.string().min(1).max(64),
  /** Lens label `［label］`; short so it fits the cue line. */
  label: z.string().trim().min(1).max(8),
  prompt: z.string().trim().min(1).max(500),
})
export type QuickAction = z.infer<typeof QuickActionSchema>

const route = z.strictObject({ id: z.uuid(), revision: z.uuid(), consent: z.uuid() }).optional().catch(undefined)

export const ModeSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().trim().min(1).max(MODE_NAME_MAX),
    /** Groups the mode list on Home and Start (I-092). */
    category: z.string().trim().max(MODE_NAME_MAX),
    /** One-line purpose; goes into the cue system prompt. */
    purpose: z.string().trim().max(300),
    cueTypes: cueTypesSchema.extend({ named: z.boolean().optional() }),
    useReferences: z.boolean().optional().catch(false),
    vaultAuto: z
      .strictObject({ mode: z.string().min(1).max(64), consent: z.uuidv4(), revision: z.uuidv4().optional() })
      .optional()
      .catch(undefined),
    hindsight: z
      .strictObject({ mode: z.string().min(1).max(64), revision: z.uuidv4(), consent: z.uuidv4() })
      .optional()
      .catch(undefined),
    inboxes: inboxGrant.optional().catch(undefined),
    cueAgent: route,
    actionAgent: route,
    namedLookup: z.boolean().optional().catch(false),
    silencePrompt: z.boolean(),
    /** 0 = off. */
    recapIntervalMin: z.number().int().min(0).max(120),
    /** Legacy manual prep note (SPEC §7): kept so stored modes stay valid; never shown or sent. */
    prepNote: z.string().max(4000),
    quickActions: z.array(QuickActionSchema).max(QUICK_ACTION_MAX),
    outputLanguage: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/),
    /** 保存しない: cues as usual, nothing persisted. */
    noSave: z.boolean(),
    builtin: z.boolean(),
    order: z.number().int(),
  })
  .transform((m) => {
    const named = m.cueTypes.named ?? (m.builtin && ['conversation', 'lecture'].includes(m.id) && m.cueTypes.explain)
    if (m.inboxes?.mode !== m.id || m.inboxes.name !== m.name) delete m.inboxes
    if (m.noSave || m.vaultAuto?.mode !== m.id) delete m.vaultAuto
    if (m.noSave || m.hindsight?.mode !== m.id) delete m.hindsight
    return { ...m, cueTypes: { ...m.cueTypes, named }, ...(!named && m.namedLookup ? { namedLookup: false } : {}) }
  })
export type Mode = z.infer<typeof ModeSchema>

const all = (on: boolean): Record<CueType, boolean> =>
  Object.fromEntries(CUE_TYPES.map((t) => [t, on])) as Record<CueType, boolean>
const only = (...ts: CueType[]): Record<CueType, boolean> => ({
  ...all(false),
  ...Object.fromEntries(ts.map((t) => [t, true])),
})

export const ANSWER_LAST: Readonly<QuickAction> = {
  id: 'qa-answer',
  label: '回答',
  prompt: '直前に出た質問に、会話の内容と一般知識をもとに短く答えてください。',
}

export function isAnswerLast({ id, label, prompt }: { id?: string; label: string; prompt: string }) {
  return id === ANSWER_LAST.id && label === ANSWER_LAST.label && prompt === ANSWER_LAST.prompt
}

/** Id of the built-in captions-only mode. Never stored in the DB, never persisted (SPEC §7). */
export const CAPTIONS_ONLY_ID = 'captions-only'
export const CAPTIONS_ONLY_DETAIL = 'AI回答なし　アプリに保存しません'

export const CAPTIONS_ONLY: Mode = {
  id: CAPTIONS_ONLY_ID,
  name: '字幕のみ',
  category: '',
  purpose: '',
  cueTypes: all(false),
  silencePrompt: false,
  recapIntervalMin: 0,
  prepNote: '',
  quickActions: [],
  outputLanguage: 'ja',
  noSave: true,
  builtin: true,
  order: 1000,
}

/** Glasses Start entry for translation (SPEC §17.2): last in the list, never a mode or activeModeId. */
export const TRANSLATE_ID = 'translate'
export const TRANSLATE_ENTRY: Mode = { ...CAPTIONS_ONLY, id: TRANSLATE_ID, name: '翻訳', order: 1001 }

/** Seeded into the DB on first run; editable afterwards. */
export const BUILTIN_MODES: readonly Mode[] = [
  {
    id: 'conversation',
    name: '会話',
    category: '基本',
    purpose: '打ち合わせや雑談で、聞かれたことへの答え、言い間違いの訂正、話を深める質問を控えめに出す。',
    cueTypes: only('answer', 'followUp', 'explain', 'named', 'factCheck', 'advice'),
    silencePrompt: false,
    recapIntervalMin: 0,
    prepNote: '',
    quickActions: [ANSWER_LAST],
    outputLanguage: 'ja',
    noSave: false,
    builtin: true,
    order: 0,
  },
  {
    id: 'listening',
    name: '傾聴',
    category: '基本',
    purpose: '一対一で相手の話を聞くとき。本当に役立つときだけ短いヒントを出し、それ以外は黙る。',
    cueTypes: only('answer', 'followUp'),
    silencePrompt: false,
    recapIntervalMin: 0,
    prepNote: '',
    quickActions: [ANSWER_LAST],
    outputLanguage: 'ja',
    noSave: false,
    builtin: true,
    order: 1,
  },
  {
    id: 'lecture',
    name: '講義',
    category: '学習',
    purpose:
      '授業や講演を聞くとき。専門用語や人名を短く説明し、話し手の問いに答え、定期的に要点をまとめる。発言は促さない。',
    cueTypes: only('answer', 'explain', 'named', 'factCheck', 'recap'),
    silencePrompt: false,
    recapIntervalMin: 10,
    prepNote: '',
    quickActions: [
      { id: 'qa-term', label: '用語', prompt: '直前に出た専門用語を一文で説明してください。' },
      ANSWER_LAST,
    ],
    outputLanguage: 'ja',
    noSave: false,
    builtin: true,
    order: 2,
  },
  {
    id: 'debate',
    name: '討論',
    category: '議論',
    purpose: '議論の場で、確度の高い事実誤りと論理の飛躍を指摘し、反論の材料を出す。意見は述べない。',
    cueTypes: only('answer', 'factCheck', 'fallacy', 'followUp'),
    silencePrompt: false,
    recapIntervalMin: 0,
    prepNote: '',
    quickActions: [
      { id: 'qa-counter', label: '反論', prompt: '直前の主張に対する反論を事実ベースで一つ挙げてください。' },
      ANSWER_LAST,
    ],
    outputLanguage: 'ja',
    noSave: false,
    builtin: true,
    order: 3,
  },
]

export function isCaptionsOnly(m: Pick<Mode, 'id'>): boolean {
  return m.id === CAPTIONS_ONLY_ID
}

/** Any AI work at all? (SPEC §6: skip all triggers if every cue type is off.) */
export function hasEnabledCues(m: Mode): boolean {
  return !isCaptionsOnly(m) && CUE_TYPES.some((t) => m.cueTypes[t])
}

/** Every startable mode: stored modes in order, 字幕のみ last. */
export function allModes(modes: readonly Mode[]): Mode[] {
  return [...modes, CAPTIONS_ONLY]
}

/** Only the fixed 字幕のみ row has no category header (SPEC §11). */
type ModeGroup = { category: string | null; modes: Mode[] }

/** Preserve first-seen category order and the order within each category (I-092). */
export function groupModes(modes: readonly Mode[]): ModeGroup[] {
  const categories = new Map<string, Mode[]>()
  for (const mode of modes) {
    if (isCaptionsOnly(mode)) continue
    const category = mode.category || 'その他'
    const items = categories.get(category)
    if (items) items.push(mode)
    else categories.set(category, [mode])
  }
  const groups: ModeGroup[] = Array.from(categories, ([category, items]) => ({ category, modes: items }))
  if (modes.some(isCaptionsOnly)) groups.push({ category: null, modes: [CAPTIONS_ONLY] })
  return groups
}

/** Glasses Start order (SPEC §5.1, §11): grouped like the Start sheet, 字幕のみ last. */
export function startOrder(modes: readonly Mode[]): Mode[] {
  return groupModes(allModes(modes)).flatMap((g) => g.modes)
}

/** A new custom mode with sensible defaults. */
export function newCustomMode(id: string, order: number): Mode {
  return {
    id,
    name: '新しいモード',
    category: '',
    purpose: '',
    cueTypes: only('answer', 'followUp', 'explain', 'factCheck'),
    silencePrompt: false,
    recapIntervalMin: 0,
    prepNote: '',
    quickActions: [ANSWER_LAST],
    outputLanguage: 'ja',
    noSave: false,
    builtin: false,
    order,
  }
}

export function sameModeLabel(a: Mode, b: Mode) {
  const key = (s: string) => s.normalize('NFKC').trim().toLowerCase()
  return key(a.name) === key(b.name) && (key(a.category) || 'その他') === (key(b.category) || 'その他')
}

export function ambiguousFolderMode(mode: Mode, modes: readonly Mode[]) {
  const label = (s: string) =>
    s
      .normalize('NFKC')
      .replace(/[\s\p{Default_Ignorable_Code_Point}]+/gu, '')
      .toLowerCase()
  return modes.some((m) => m.id !== mode.id && label(m.name) === label(mode.name))
}
