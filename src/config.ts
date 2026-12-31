import { z } from 'zod'
import { digestKey, digestZone } from './digest-wire'
import { homeEntity } from './home-state'
import { homeToken, includesHomeToken } from './home-token'
import { RateSchema } from './llm/pricing'
import {
  allowedSearx,
  CUSTOM_PRESET_ID,
  deepgramOrigin,
  GEMINI_SPEECH_MODEL,
  GEMINI_URL,
  isAllowedOrigin,
  LLM_PRESETS,
  type LlmApiStyle,
  NOT_WHITELISTED_MESSAGE,
  type ProviderKind,
  REALTIME_MODEL,
  REALTIME_URL,
  SONIOX_LANGUAGES,
  SONIOX_URL,
  type StructuredOutput,
  speechOrigin,
  sttPresets,
  TAVILY,
} from './providers'
import { KEY_SHAPED, SECRET_FORMATS } from './secret-formats'
import type { MicSource } from './stt/types'

/**
 * Settings v2 (SPEC §8, §11): types, defaults, validation, persistence.
 *
 * Keys live only in per-provider records stored via bridge.setLocalStorage on the phone. Each
 * record's key is bound to the origin it was entered for (Endpoint). LLM and STT records are
 * separate lists, so the LLM client can never receive an STT key and vice versa.
 */

/** A base URL and the secret that may be sent to it — and nowhere else. */
export interface Endpoint {
  /** Canonical, e.g. "https://api.openai.com/v1" (see canonicalBaseUrl). https:// or wss:// only. */
  readonly baseUrl: string
  /** Empty string = not set. Never logged, never rendered. Read it only via credentialFor(). */
  readonly apiKey: string
  /**
   * Origin of `baseUrl` at the moment `apiKey` was entered. Stored separately so that editing
   * `baseUrl` later can never silently carry the key to a new host.
   */
  readonly keyOrigin: string
}

/**
 * Canonical absolute https:// or wss:// URL without trailing slash, or null.
 * Requires an explicit "scheme://host" so inputs like "https:api.openai.com/v1" (which the
 * WHATWG parser accepts but fetch() would resolve relative to the app's own host) are rejected.
 * No credentials, query or fragment allowed in a base URL.
 */
export const davPassword = z.string().regex(/^g2dav_[A-Za-z0-9_-]{43}$/)
const davRecord = z.strictObject({
  origin: z
    .string()
    .max(255)
    .regex(/^https:\/\/[a-z0-9.-]+$/),
  apiKey: davPassword,
  revision: z.uuidv4(),
})

export const obsidianToken = z.string().regex(/^g2obs_[A-Za-z0-9_-]{43}$/)
const obsidianRecord = davRecord.extend({ apiKey: obsidianToken })

import { githubRecord } from './github-connection'
export const hasDedicatedKey = (value: string) =>
  includesHomeToken(value) ||
  /ck_live_[A-Za-z0-9_-]{12,}/i.test(value) ||
  /ZzI6ZzJ(?:kYXZf|jYWxf)[A-Za-z0-9+/]{58}={0,2}|github_pat_[A-Za-z0-9_]{32,}|hsk_[A-Za-z0-9._~+/-]{12,}|g2(?:(?:obs|dav|cal|dg|rm|qa|sc|sl|br|pw|pr|ac|ar|bc|bk)_[A-Za-z0-9_-]{43}|qg_[a-f0-9]{32})/i.test(
    value,
  )
export function canonicalBaseUrl(input: string): string | null {
  if (hasDedicatedKey(input)) return null
  const raw = input.trim()
  if (!/^(https|wss):\/\/[^/\\?#@\s]+/i.test(raw)) return null
  let u: URL
  try {
    u = new URL(raw)
    // Connection tests may run before settings exist. Reject a pasted 32-byte
    // configuration fingerprint even if its Base64 punctuation is URL-encoded.
    if (/[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=/.test(decodeURIComponent(u.pathname))) return null
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'wss:') return null
  if (u.username || u.password || u.search || u.hash) return null
  return u.href.replace(/\/+$/, '')
}

/** Origin of a canonical base URL, or null. wss:// and https:// are different origins. */
export function originOf(url: string): string | null {
  const c = canonicalBaseUrl(url)
  return c === null ? null : new URL(c).origin
}

/**
 * The ONLY way to read a key for sending. Returns the key only if the endpoint's current
 * origin is exactly the origin the key was entered for.
 */
export function credentialFor(e: Endpoint): string | null {
  if (e.apiKey === '' || hasDedicatedKey(e.apiKey)) return null
  // The stored baseUrl must already be canonical, so what is sent is exactly what was checked.
  if (canonicalBaseUrl(e.baseUrl) !== e.baseUrl) return null
  const origin = originOf(e.baseUrl)
  if (origin === null || origin !== e.keyOrigin) return null
  return e.apiKey
}

/**
 * Applies a settings-form edit to one endpoint.
 *  - newKey non-empty → store it bound to the new URL's origin.
 *  - newKey empty and origin unchanged → keep the old key.
 *  - newKey empty and origin changed → DROP the old key (user must re-enter it).
 *  - invalid / non-absolute URL → no key at all.
 * The stored baseUrl is always the canonical form that was checked.
 */
export function applyEndpointEdit(prev: Endpoint, newBaseUrl: string, newKey: string): Endpoint {
  const canonical = canonicalBaseUrl(newBaseUrl)
  // Invalid URL: keep the user's text so the form can show it, but bind no key to it.
  if (canonical === null) return { baseUrl: newBaseUrl.trim(), apiKey: '', keyOrigin: '' }
  const baseUrl = canonical
  const origin = originOf(baseUrl) ?? ''
  const key = newKey.trim()
  if (key !== '') return { baseUrl, apiKey: key, keyOrigin: origin }
  if (origin !== '' && origin === prev.keyOrigin && originOf(prev.baseUrl) === origin) {
    return { baseUrl, apiKey: prev.apiKey, keyOrigin: prev.keyOrigin }
  }
  return { baseUrl, apiKey: '', keyOrigin: '' }
}

export type { MicSource } from './stt/types'
export type Width = 'narrow' | 'medium' | 'wide'
export type SttLanguageMode = 'ja' | 'pinned' | 'multi'

const id = z.string().min(1).max(64)
const endpointSchema = z.object({
  baseUrl: z.string().max(2048),
  apiKey: z.string().max(4096),
  keyOrigin: z.string().max(2048),
})

/** 考える量 per LLM record (SPEC §8, owner decision 2026-12-14). `auto` = send no parameter. */
export const REASONING_EFFORTS = ['auto', 'minimal', 'low', 'medium', 'high'] as const
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number]
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'minimal'

/** Do not replace a lower effort with an untested provider default at End (§8). */
export const isReducedEffort = (effort: ReasoningEffort): boolean => effort === 'minimal' || effort === 'low'

/**
 * AI per use (SPEC §8.1, owner decision 2026-12-14): cues = live hints (incl. silence prompt and
 * recaps), actions = quick actions, summary = summary folds + 要約, translate = translation mode.
 */
export const LLM_USES = ['cues', 'actions', 'summary', 'translate'] as const
export type LlmUse = (typeof LLM_USES)[number]
/** 考える量 when a use sets none: instant uses 最小, accuracy-first uses more. */
export const USE_DEFAULT_EFFORT: Readonly<Record<LlmUse, ReasoningEffort>> = {
  cues: 'minimal',
  actions: 'low',
  summary: 'medium',
  translate: 'minimal',
}
/** null = the default: recordId → activeLlmId, model → the record's model, effort → USE_DEFAULT_EFFORT. */
export interface LlmUseSetting {
  readonly recordId: string | null
  readonly model: string | null
  readonly effort: ReasoningEffort | null
}
const USE_UNSET: LlmUseSetting = { recordId: null, model: null, effort: null }
const llmUseSchema = z
  .object({
    recordId: id.nullable().catch(null),
    model: z.string().trim().max(200).nullable().catch(null),
    effort: z.enum(REASONING_EFFORTS).nullable().catch(null),
  })
  .catch(USE_UNSET)

export const LlmRecordSchema = z.object({
  id,
  presetId: z.string().min(1).max(32),
  label: z.string().max(40),
  endpoint: endpointSchema,
  apiStyle: z.enum(['chat', 'responses']),
  /** Free-form model name. The whole point of the app. */
  model: z.string().max(200),
  structuredOutput: z.enum(['json_schema', 'json_object', 'prompt']),
  /** 考える量 (SPEC §8): missing or unknown (records saved before v3.1) = minimal, no migration. */
  reasoningEffort: z.enum(REASONING_EFFORTS).catch(DEFAULT_REASONING_EFFORT),
})
export type LlmRecord = z.infer<typeof LlmRecordSchema>

export const SttRecordSchema = z.object({
  id,
  presetId: z.string().min(1).max(32),
  label: z.string().max(40),
  endpoint: endpointSchema,
  model: z.string().max(100),
  languageMode: z.enum(['ja', 'pinned', 'multi']),
  /** BCP-47 code used when languageMode = 'pinned'. */
  pinnedLanguage: z.string().max(16),
  spokenLanguages: z.array(z.string().max(3)).max(80).optional().catch(undefined),
  restrictLanguages: z.boolean().optional().catch(undefined),
})
export type SttRecord = z.infer<typeof SttRecordSchema>

/** Runtime config handed to the LLM client / STT engine: exactly one record. */
export type LlmSettings = LlmRecord
export type SttSettings = SttRecord

const W = z.enum(['narrow', 'medium', 'wide'])

/** Max records per provider list. Enforced on add (putRecord) and save; never by dropping a stored list. */
export const MAX_RECORDS = 20

/** Drops corrupt records instead of failing the whole settings blob; never drops valid ones. */
const recordList = <T extends z.ZodType>(schema: T) =>
  z.array(z.unknown()).transform((xs) =>
    xs.flatMap((x) => {
      const r = schema.safeParse(x)
      return r.success ? [r.data as z.infer<T>] : []
    }),
  )

const DEFAULT_LLM_ID = 'llm-openai'
const DEFAULT_STT_ID = 'stt-deepgram'

export function newLlmRecord(presetId: string, recordId: string): LlmRecord {
  const p = LLM_PRESETS.find((x) => x.id === presetId)
  return {
    id: recordId,
    presetId: p ? p.id : CUSTOM_PRESET_ID,
    label: p ? p.name : 'その他',
    endpoint: { baseUrl: p ? p.baseUrl : '', apiKey: '', keyOrigin: '' },
    apiStyle: p ? p.apiStyle : 'chat',
    model: '',
    structuredOutput: p ? p.structuredOutput : 'json_object',
    reasoningEffort: DEFAULT_REASONING_EFFORT,
  }
}

export function newSttRecord(presetId: string, recordId: string): SttRecord {
  const presets = sttPresets()
  const p = presets.find((x) => x.id === presetId) ?? (presetId === 'hosted' ? undefined : presets[0])
  if (!p) throw new Error('no STT preset')
  return {
    id: recordId,
    presetId: p.id,
    label: p.name,
    endpoint: { baseUrl: p.baseUrl, apiKey: '', keyOrigin: '' },
    ...(p.id === 'soniox' ? { spokenLanguages: [], restrictLanguages: false } : {}),
    model:
      p.id === 'hosted'
        ? 'whisper-1'
        : p.id === 'gemini-speech'
          ? GEMINI_SPEECH_MODEL
          : p.id === 'realtime'
            ? REALTIME_MODEL
            : p.id === 'soniox'
              ? 'stt-rt-v6'
              : 'nova-3',
    languageMode: 'ja',
    pinnedLanguage: 'en',
  }
}

export const hubTools = [
  'record',
  'captions',
  'tasks',
  'reader',
  'translate',
  'present',
  'terminal',
  'type',
  'ask',
  'calendar',
  'vault',
  'inbox',
] as const
export type HubTool = (typeof hubTools)[number]
const defaultHubTools: HubTool[] = hubTools.filter((id) => id !== 'vault' && id !== 'inbox')
const hubSchema = z.object({
  briefs: z.boolean().catch(false),
  style: z.enum(['modes', 'text', 'cards', 'plain']).catch('modes'),
  blank: z.boolean().catch(false),
  hour12: z.boolean().catch(false),
  dayFirst: z.boolean().catch(false),
  tools: z
    .array(z.string())
    .catch([])
    .transform((ids) => {
      const valid = [...new Set(ids.filter((x): x is HubTool => hubTools.some((id) => id === x)))]
      return valid.length ? valid : [...defaultHubTools]
    }),
})
export const liveLanguages = {
  off: 'オフ',
  all: 'すべての外国語',
  en: '英語',
  zh: '中国語',
  ko: '韓国語',
  fr: 'フランス語',
  es: 'スペイン語',
  de: 'ドイツ語',
  it: 'イタリア語',
  pt: 'ポルトガル語',
  nl: 'オランダ語',
  hi: 'ヒンディー語',
  ru: 'ロシア語',
  vi: 'ベトナム語',
  th: 'タイ語',
  id: 'インドネシア語',
  ar: 'アラビア語',
} as const
const { off: _off, all: _all, ...spoken } = liveLanguages
export const localLanguages = { ja: '日本語', ...spoken } as const
export type LocalLanguage = keyof typeof localLanguages
const service = z.enum(['tavily', 'searxng'])
export type SearchService = z.infer<typeof service>
const searchFields = z.object({
  enabled: z.boolean(),
  primary: service,
  backup: z.boolean(),
  portraits: z.boolean().default(false),
  daily: z.number().int().min(1).max(1000),
  tavily: endpointSchema.refine(
    (e) =>
      e.baseUrl === TAVILY &&
      (e.apiKey === '' ? e.keyOrigin === '' : credentialFor(e) !== null && /^[!-~]+$/.test(e.apiKey)),
  ),
  searxng: z
    .string()
    .max(2048)
    .refine((s) => !s || allowedSearx(s)),
})
export const searchSchema = searchFields.refine(
  (s) =>
    !s.enabled ||
    (((s.primary === 'searxng' && !s.backup) || !!s.tavily.apiKey) &&
      ((s.primary === 'tavily' && !s.backup) || !!s.searxng)),
)
export type SearchConfig = z.infer<typeof searchSchema>
const noSearch: SearchConfig = {
  enabled: false,
  primary: 'tavily',
  backup: false,
  portraits: false,
  daily: 20,
  tavily: { baseUrl: TAVILY, apiKey: '', keyOrigin: '' },
  searxng: '',
}
export const calendarEnvelope = z
  .string()
  .max(6000)
  .regex(/^[A-Za-z0-9+/]{16}\.[A-Za-z0-9+/]{23,}={0,2}$/)
  .refine((value) => {
    if (value.length > 6000) return false
    try {
      const ciphertext = value.slice(17)
      const bytes = atob(ciphertext)
      return bytes.length >= 17 && btoa(bytes) === ciphertext
    } catch {
      return false
    }
  })
export const mailRecord = z.strictObject({
  origin: z
    .string()
    .max(255)
    .refine((v) => v.startsWith('https://') && URL.canParse(v) && new URL(v).origin === v),
  generation: z.string().regex(/^[a-f0-9]{32}$/),
  apiKey: z.string().regex(/^g2rm_[A-Za-z0-9_-]{43}$/),
})
export const digestEndpoint = z.strictObject({ origin: mailRecord.shape.origin, apiKey: digestKey })
export const digestBinding = z.strictObject({
  pin: z
    .base64()
    .length(44)
    .regex(/[AEIMQUYcgkosw048]=$/),
  zone: digestZone,
})
export const digestConnection = digestEndpoint.extend(digestBinding.shape)
export const digestRecord = z.strictObject({ revision: z.uuidv4(), connection: digestConnection })
export const bookmarkConnection = z.strictObject({
  service: z.enum(['raindrop', 'karakeep']),
  origin: mailRecord.shape.origin,
  apiKey: z
    .string()
    .min(12)
    .max(512)
    .regex(/^[A-Za-z0-9._~+/-]+=*$/),
})
export const bookmarkRecord = bookmarkConnection.extend({ revision: z.uuidv4() })
const bookmarkSettings = z.strictObject({
  raindrop: bookmarkRecord.extend({ service: z.literal('raindrop') }).nullable(),
  karakeep: bookmarkRecord.extend({ service: z.literal('karakeep') }).nullable(),
})
export const todoistToken = z
  .string()
  .regex(/^[A-Za-z0-9]{32,128}$/)
  .refine((s) => !SECRET_FORMATS.some((pattern) => s.search(pattern) >= 0))
export const cheslyToken = z
  .string()
  .regex(/^ck_live_[A-Za-z0-9_-]{16,512}$/)
  .refine((value) => !SECRET_FORMATS.some((re) => value.slice(8).search(re) >= 0))
export const cheslyOwner = z.strictObject({
  user: z
    .string()
    .max(160)
    .regex(/^usr_[a-zA-Z0-9_-]+$/),
  key: z
    .string()
    .max(160)
    .regex(/^[a-zA-Z0-9_-]+$/),
  scope: z.enum(['full', 'read']),
})
const cheslyRecord = z.strictObject({ apiKey: cheslyToken, owner: cheslyOwner, revision: z.uuidv4() })
const homeLabel = z
  .string()
  .min(1)
  .max(32)
  .refine((v) => v === v.trim() && !/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u.test(v))
export const homeDevice = z.strictObject({ entity: homeEntity, label: homeLabel, enabled: z.boolean() })
export const homeRecord = davRecord.extend({
  apiKey: homeToken,
  devices: z
    .array(homeDevice)
    .max(32)
    .refine(
      (rows) =>
        new Set(rows.map((r) => r.entity)).size === rows.length &&
        new Set(rows.map((r) => r.label.normalize('NFKC').toLowerCase())).size === rows.length,
    ),
})
export const caldavPassword = z.string().regex(/^g2cal_[A-Za-z0-9_-]{43}$/)
export const caldavRecord = davRecord
  .omit({ revision: true })
  .extend({ apiKey: caldavPassword, generation: z.uuidv4() })
export const todoistRecord = z.strictObject({ apiKey: todoistToken, generation: z.uuidv4() })
export const hindsightConnection = z.strictObject({
  origin: mailRecord.shape.origin,
  bank: z.union([z.string().regex(/^[A-Za-z0-9_-]{1,31}$/), z.uuid()]),
  apiKey: z.string().regex(/^hsk_[A-Za-z0-9._~+/-]{12,508}={0,2}$/),
})
export const hindsightRecord = hindsightConnection.extend({ revision: z.uuidv4() })
export const scriptServiceRecord = z.strictObject({
  origin: mailRecord.shape.origin,
  apiKey: z.string().regex(/^g2sc_[A-Za-z0-9_-]{43}$/),
})
export const roomRecord = z.strictObject({
  code: z.string().regex(/^[A-HJ-NP-Z2-9]{6}$/),
  session: z.string().regex(/^[a-f0-9]{32}$/),
})
export const audienceRecord = z.strictObject({
  origin: mailRecord.shape.origin,
  apiKey: z.string().regex(/^g2qa_[A-Za-z0-9_-]{43}$/),
  room: roomRecord.nullable(),
})
const calendarRecord = z
  .strictObject({
    origin: z
      .string()
      .max(255)
      .refine((v) => URL.canParse(v) && v.startsWith('https://') && new URL(v).origin === v),
    generation: z.string().refine(validResetId),
    envelope: calendarEnvelope,
  })
  .nullable()
const devicePart = z.string().regex(/^[a-zA-Z0-9_-]{43}$/)
export const agentRecord = z.strictObject({
  revision: z.uuid().optional(),
  device: z
    .strictObject({
      record: z.uuid(),
      origin: z.string(),
      x: devicePart,
      d: devicePart,
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
  id: z.uuid(),
  kind: z.enum(['hermes', 'openclaw', 'model']),
  label: z
    .string()
    .min(1)
    .max(40)
    .regex(/^[^\p{C}]+$/u),
  model: z
    .string()
    .max(200)
    .regex(/^[^\p{C}]*$/u),
  endpoint: endpointSchema,
})
export type AgentRecord = z.infer<typeof agentRecord>
export const DEFAULT_SETTINGS = {
  commands: [] as string[],
  agents: [] as AgentRecord[],
  defaultAgentId: null as string | null,
  askAgentId: null as string | null,
  bookmarks: { raindrop: null, karakeep: null },
  obsidian: null,
  webdav: null,
  github: null,
  hindsight: null,
  scriptService: null,
  audience: null,
  mail: null,
  calendar: null,
  todoist: null,
  digest: null,
  chesly: null,
  home: null,
  caldav: null,
  googleTasks: null,
  onedrive: null,
  drive: null,
  weather: null,
  search: noSearch,
  hub: hubSchema.parse({}),
  version: 2 as const,
  llmProviders: [newLlmRecord('openai', DEFAULT_LLM_ID)],
  sttProviders: [newSttRecord('deepgram', DEFAULT_STT_ID)],
  activeLlmId: DEFAULT_LLM_ID as string | null,
  fallbackSpeech: null as LocalLanguage | null,
  localSpeech: null as LocalLanguage | null,
  activeSttId: DEFAULT_STT_ID as string | null,
  mic: 'glasses' as MicSource,
  display: {
    cueWidth: 'wide' as Width,
    liveLanguage: 'off' as keyof typeof liveLanguages,
    showSupport: true,
    showMinutes: true,
    transcriptStrip: true,
    cueHoldSec: 20,
    captionWidth: 'wide' as Width,
    clearAfterQuietSec: 0 as 0 | 5 | 10 | 30,
    hideOwnWords: false,
    /** Default cue presentation state 控えめ (SPEC §5.4: generate + save, not shown on lens). */
    quietCues: false,
  },
  caps: { sessionCalls: 300, dailyCalls: 1500, cueMaxTokens: 120, actionMaxTokens: 400 },
  appearance: 'auto' as 'light' | 'dark' | 'auto',
  llmUse: {
    cues: USE_UNSET,
    actions: USE_UNSET,
    summary: USE_UNSET,
    translate: USE_UNSET,
  } as Record<LlmUse, LlmUseSetting>,
  activeModeId: 'conversation',
  lastSeenVersion: '',
  onboarded: false,
  /** First-session hint card on the lens was dismissed (SPEC §5.1, I-037). */
  lensHintSeen: false,
  lensOff: false,
  scriptHidePaused: false,
  scriptDoubleExit: true,
  privateMode: false,
  debugLog: false,
}

const D = DEFAULT_SETTINGS
/**
 * Each field falls back independently. Storage and document errors are handled by loadSettings.
 */
export const SettingsSchema = z.object({
  commands: z.array(z.string().min(1).max(2000)).max(20).catch([]),
  agents: recordList(agentRecord)
    .refine((rows) => rows.length <= MAX_RECORDS && new Set(rows.map((row) => row.id)).size === rows.length)
    .catch([]),
  defaultAgentId: z.uuid().nullable().catch(null),
  askAgentId: z.uuid().nullable().catch(null),
  bookmarks: bookmarkSettings.catch(() => ({ raindrop: null, karakeep: null })),
  obsidian: obsidianRecord.nullable().catch(null),
  webdav: davRecord.nullable().catch(null),
  github: githubRecord.nullable().catch(null),
  hindsight: hindsightRecord.nullable().catch(null),
  scriptService: scriptServiceRecord.nullable().catch(null),
  audience: audienceRecord.nullable().catch(null),
  mail: mailRecord.nullable().catch(null),
  calendar: calendarRecord.catch(null),
  digest: digestRecord.nullable().catch(null),
  chesly: cheslyRecord.nullable().catch(null),
  home: homeRecord.nullable().catch(null),
  caldav: caldavRecord.nullable().catch(null),
  todoist: todoistRecord.nullable().catch(null),
  googleTasks: calendarRecord.catch(null),
  onedrive: calendarRecord.catch(null),
  drive: calendarRecord.catch(null),
  search: searchSchema.catch(({ input }) => {
    // A private origin can disappear on upgrade. Revoke consent, retain independent valid entries.
    const recovered = searchFields.shape
    const fields = z
      .object({
        tavily: recovered.tavily.catch(noSearch.tavily),
        searxng: recovered.searxng.catch(''),
        daily: recovered.daily.catch(noSearch.daily),
        primary: recovered.primary.catch(noSearch.primary),
      })
      .safeParse(input)
    return structuredClone({ ...noSearch, ...(fields.success ? fields.data : {}) })
  }),
  weather: z
    .object({
      consent: z.literal(true),
      label: z
        .string()
        .trim()
        .min(1)
        .max(180)
        .regex(/^[^\p{C}]+$/u),
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      fahrenheit: z.boolean(),
    })
    .nullable()
    .catch(null),
  hub: hubSchema.catch(D.hub),
  rates: z
    .array(RateSchema.nullable().catch(null))
    .transform((rows) => rows.filter((r) => r !== null))
    .optional()
    .catch(undefined),
  version: z.literal(2).catch(2),
  llmProviders: recordList(LlmRecordSchema).catch(D.llmProviders),
  sttProviders: recordList(SttRecordSchema).catch(D.sttProviders),
  activeLlmId: id.nullable().catch(D.activeLlmId),
  fallbackSpeech: z
    .enum(Object.keys(localLanguages) as LocalLanguage[])
    .nullable()
    .default(null),
  localSpeech: z
    .enum(Object.keys(localLanguages) as LocalLanguage[])
    .nullable()
    .default(null),
  activeSttId: id.nullable().catch(D.activeSttId),
  mic: z.enum(['glasses', 'phone']).catch(D.mic),
  display: z
    .object({
      cueWidth: W.catch(D.display.cueWidth),
      liveLanguage: z.enum(Object.keys(liveLanguages) as (keyof typeof liveLanguages)[]).catch('off'),
      showSupport: z.boolean().catch(true),
      showMinutes: z.boolean().catch(true),
      transcriptStrip: z.boolean().catch(D.display.transcriptStrip),
      cueHoldSec: z.number().int().min(5).max(120).catch(D.display.cueHoldSec),
      captionWidth: W.catch(D.display.captionWidth),
      clearAfterQuietSec: z.union([z.literal(0), z.literal(5), z.literal(10), z.literal(30)]).catch(0),
      hideOwnWords: z.boolean().catch(D.display.hideOwnWords),
      quietCues: z.boolean().catch(D.display.quietCues),
    })
    .catch(D.display),
  caps: z
    .object({
      sessionCalls: z.number().int().min(1).max(5000).catch(D.caps.sessionCalls),
      dailyCalls: z.number().int().min(1).max(20000).catch(D.caps.dailyCalls),
      cueMaxTokens: z.number().int().min(16).max(1000).catch(D.caps.cueMaxTokens),
      actionMaxTokens: z.number().int().min(16).max(4000).catch(D.caps.actionMaxTokens),
    })
    .catch(D.caps),
  appearance: z.enum(['light', 'dark', 'auto']).catch(D.appearance),
  llmUse: z
    .object({
      cues: llmUseSchema,
      actions: llmUseSchema,
      summary: llmUseSchema,
      translate: llmUseSchema,
    })
    .catch(D.llmUse),
  activeModeId: id.catch(D.activeModeId),
  lastSeenVersion: z.string().max(32).catch(''),
  firstDay: z.iso.date().optional().catch(undefined),
  onboarded: z.boolean().catch(false),
  lensHintSeen: z.boolean().catch(false),
  memoryConsent: z.string().refine(validResetId).optional().catch(undefined),
  summaryGeneration: z.string().refine(validResetId).optional().catch(undefined),
  lensOff: z.boolean().default(false).catch(true),
  scriptHidePaused: z.boolean().catch(false),
  scriptDoubleExit: z.boolean().catch(true),
  privateMode: z.boolean().default(false).catch(true),
  debugLog: z.boolean().catch(false),
})
export type Settings = z.infer<typeof SettingsSchema>

export type ConversationAI = Pick<Settings['display'], 'showSupport' | 'showMinutes'>

export function conversationAI({ showSupport, showMinutes }: ConversationAI): ConversationAI {
  return { showSupport, showMinutes }
}

export function conversationUse(ai: ConversationAI) {
  return ai.showSupport ? 'cues' : ai.showMinutes ? 'summary' : null
}

export type ValidationIssue = { readonly field: string; readonly message: string }

function endpointIssues(e: Endpoint, kind: ProviderKind, keyRequired: boolean, prefix: string): ValidationIssue[] {
  const out: ValidationIssue[] = []
  const c = canonicalBaseUrl(e.baseUrl)
  if (c === null || c !== e.baseUrl) {
    out.push({
      field: `${prefix}.baseUrl`,
      message:
        kind === 'stt'
          ? 'wss:// または https:// で始まるURLを入力してください'
          : 'https:// で始まるURLを入力してください',
    })
    return out
  }
  const origin = originOf(c) ?? ''
  if (!isAllowedOrigin(origin, kind)) out.push({ field: `${prefix}.baseUrl`, message: NOT_WHITELISTED_MESSAGE })
  else if (hasDedicatedKey(e.apiKey))
    out.push({ field: `${prefix}.apiKey`, message: '専用サービスのキーは使用できません' })
  else if (keyRequired && credentialFor(e) === null)
    out.push({ field: `${prefix}.apiKey`, message: 'APIキーを入力してください' })
  return out
}

/** Pure. Problems in one LLM record (form-level). Custom records may be keyless (SPEC §8). */
export function validateLlmRecord(r: LlmRecord, prefix = 'llm'): ValidationIssue[] {
  const out = endpointIssues(r.endpoint, 'llm', r.presetId !== CUSTOM_PRESET_ID, prefix)
  if (hasDedicatedKey(r.model)) out.push({ field: `${prefix}.model`, message: '専用サービスのキーは使用できません' })
  else if (r.model.trim() === '') out.push({ field: `${prefix}.model`, message: 'モデル名を入力してください' })
  if (r.endpoint.baseUrl.startsWith('wss:'))
    out.push({ field: `${prefix}.baseUrl`, message: 'https:// で始まるURLを入力してください' })
  return out
}

/** Pure. Problems in one STT record. */
export function validateSttRecord(r: SttRecord, prefix = 'stt'): ValidationIssue[] {
  const out = endpointIssues(r.endpoint, 'stt', true, prefix)
  if (r.presetId === 'hosted') {
    const origin = speechOrigin()
    if (!origin || r.endpoint.baseUrl !== origin + '/v1')
      out.push({ field: prefix + '.baseUrl', message: NOT_WHITELISTED_MESSAGE })
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}$/.test(r.model) ||
      (r.endpoint.apiKey && r.model.includes(r.endpoint.apiKey))
    )
      out.push({ field: prefix + '.model', message: 'モデル名は半角英数字と記号で100文字以内で入力してください' })
    if (r.languageMode === 'pinned' && !/^[a-z]{2}$/.test(r.pinnedLanguage))
      out.push({ field: prefix + '.pinnedLanguage', message: '言語コードを英小文字2文字で入力してください' })
  } else if (r.presetId === 'realtime' || r.presetId === 'gemini-speech') {
    const google = r.presetId === 'gemini-speech'
    if (r.endpoint.baseUrl !== (google ? GEMINI_URL : REALTIME_URL))
      out.push({ field: prefix + '.baseUrl', message: '音声認識の接続先を確認してください' })
    if (r.model !== (google ? GEMINI_SPEECH_MODEL : REALTIME_MODEL))
      out.push({ field: prefix + '.model', message: '音声認識のモデルを確認してください' })
    if (r.languageMode === 'pinned' && !/^[a-z]{2}$/.test(r.pinnedLanguage))
      out.push({ field: prefix + '.pinnedLanguage', message: '言語コードを英小文字2文字で入力してください' })
  } else if (r.presetId === 'soniox') {
    if (r.endpoint.baseUrl !== SONIOX_URL)
      out.push({ field: prefix + '.baseUrl', message: 'Soniox の接続先を確認してください' })
    if (r.languageMode === 'pinned' && !SONIOX_LANGUAGES.includes(r.pinnedLanguage))
      out.push({ field: prefix + '.pinnedLanguage', message: '対応する言語を選んでください' })
    if (
      r.languageMode === 'multi' &&
      ((r.restrictLanguages && !r.spokenLanguages?.length) ||
        r.spokenLanguages?.some((l) => !SONIOX_LANGUAGES.includes(l)))
    )
      out.push({ field: prefix + '.spokenLanguages', message: '話す言語を選んでください' })
  } else if (r.presetId !== 'deepgram' || !deepgramOrigin(originOf(r.endpoint.baseUrl)))
    out.push({ field: prefix + '.baseUrl', message: NOT_WHITELISTED_MESSAGE })
  if (unsafeSpeechModel(r)) out.push({ field: `${prefix}.model`, message: 'モデル名にキーは使えません' })
  else if (r.model.trim() === '') out.push({ field: `${prefix}.model`, message: 'モデル名を入力してください' })
  if (r.languageMode === 'pinned' && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(r.pinnedLanguage))
    out.push({ field: `${prefix}.pinnedLanguage`, message: '言語コードを入力してください（例: en）' })
  return out
}

export const activeLlm = (s: Settings): LlmRecord | undefined => s.llmProviders.find((r) => r.id === s.activeLlmId)
export const activeStt = (s: Settings): SttRecord | undefined => s.sttProviders.find((r) => r.id === s.activeSttId)
export type Recognition = SttRecord | { local: LocalLanguage }
export function recognition(s: Settings): Recognition | undefined {
  if (s.localSpeech) return { local: s.localSpeech }
  const r = activeStt(s)
  return r && !unsafeSpeechModel(r, s) ? r : undefined
}
export function speechIssues(r: Recognition) {
  return 'local' in r ? [] : validateSttRecord(r)
}

/** The record a use calls (its own, else the default AI record); undefined = none. */
export function recordForUse(s: Settings, use: LlmUse): LlmRecord | undefined {
  const own = s.llmUse[use].recordId
  return (own === null ? undefined : s.llmProviders.find((r) => r.id === own)) ?? activeLlm(s)
}

/** 考える量 a use sends (SPEC §8.1). */
export const effortForUse = (s: Settings, use: LlmUse): ReasoningEffort =>
  s.llmUse[use].effort ?? USE_DEFAULT_EFFORT[use]

/**
 * What a use sends (SPEC §8.1): its record with the model override and the use's 考える量 applied.
 * Endpoint and key stay the record's own, so the key still goes only to that record's origin.
 */
export function llmForUse(s: Settings, use: LlmUse): LlmRecord | undefined {
  const r = recordForUse(s, use)
  if (!r) return undefined
  const model = s.llmUse[use].model?.trim() || r.model
  return { ...r, model, reasoningEffort: effortForUse(s, use) }
}

/**
 * Pure. Every problem that stops a start (SPEC §8.1): the active STT record plus, unless `use` is
 * null, the effective record of the use the start needs (`llmForUse`: its own record, else the
 * default). Ordinary sessions use conversationUse, translation uses translate and 字幕のみ needs STT only.
 */
export function validateSettings(s: Settings, use: LlmUse | null = conversationUse(s.display)): ValidationIssue[] {
  const out: ValidationIssue[] = []
  const stt = recognition(s)
  if (!stt) out.push({ field: 'stt', message: '音声認識の接続先を選んでください' })
  else out.push(...speechIssues(stt))
  if (use !== null) {
    const llm = llmForUse(s, use)
    if (!llm) out.push({ field: 'llm', message: 'AIの接続先を選んでください' })
    else out.push(...validateLlmRecord(llm))
  }
  return out
}

export function conversationSetupMessages(
  s: Settings,
  use: 'cues' | 'summary' | null = conversationUse(s.display),
): string[] {
  const ai = use === 'summary' ? '議事録用AI' : '会話サポート用AI'
  const messages = validateSettings(s, use).map(({ field, message }) => {
    if (field === 'llm') return `${ai}の接続先を選んでください`
    const label = field.startsWith('stt.') ? '音声認識' : field.startsWith('llm.') ? ai : ''
    if (!label) return message
    return label + (field.endsWith('.apiKey') || field.endsWith('.model') ? 'の' : '　') + message
  })
  return [...new Set(messages)]
}

/** Edits one record's base URL / key with key↔origin binding (applyEndpointEdit). */
export function editRecordEndpoint<T extends { endpoint: Endpoint }>(r: T, baseUrl: string, newKey: string): T {
  return { ...r, endpoint: applyEndpointEdit(r.endpoint, baseUrl, newKey) }
}

/** Switching provider changes the active id only; other records keep their keys (I-122). */
export function setActive(s: Settings, kind: ProviderKind, recordId: string): Settings {
  const list: readonly { id: string }[] = kind === 'llm' ? s.llmProviders : s.sttProviders
  if (!list.some((r) => r.id === recordId)) return s
  return kind === 'llm' ? { ...s, activeLlmId: recordId } : { ...s, activeSttId: recordId }
}

/** Upsert a record by id. */
export function putRecord(s: Settings, kind: 'llm', r: LlmRecord): Settings
export function putRecord(s: Settings, kind: 'stt', r: SttRecord): Settings
export function putRecord(s: Settings, kind: ProviderKind, r: LlmRecord | SttRecord): Settings {
  const up = <X extends { id: string }>(xs: readonly X[], x: X): X[] => {
    if (xs.some((y) => y.id === x.id)) return xs.map((y) => (y.id === x.id ? x : y))
    if (xs.length >= MAX_RECORDS) throw new RangeError('too many provider records')
    return [...xs, x]
  }
  return kind === 'llm'
    ? {
        ...s,
        ...(s.rates && { rates: s.rates.filter((x) => x.recordId !== r.id || x.baseUrl === r.endpoint.baseUrl) }),
        llmProviders: up(s.llmProviders, r as LlmRecord),
      }
    : { ...s, sttProviders: up(s.sttProviders, r as SttRecord) }
}

/** Delete a record (and with it its key). Clears the active id if it pointed there. */
export function deleteRecord(s: Settings, kind: ProviderKind, recordId: string): Settings {
  if (kind === 'llm') {
    // Uses that called this record go back to the default AI (its model override goes with it).
    const llmUse = { ...s.llmUse }
    for (const u of LLM_USES)
      if (llmUse[u].recordId === recordId) llmUse[u] = { ...llmUse[u], recordId: null, model: null }
    return {
      ...s,
      ...(s.rates && { rates: s.rates.filter((x) => x.recordId !== recordId) }),
      llmProviders: s.llmProviders.filter((r) => r.id !== recordId),
      activeLlmId: s.activeLlmId === recordId ? null : s.activeLlmId,
      llmUse,
    }
  }
  return {
    ...s,
    sttProviders: s.sttProviders.filter((r) => r.id !== recordId),
    activeSttId: s.activeSttId === recordId ? null : s.activeSttId,
  }
}

/** Phone list chip per record (I-111). */
export function recordChip(r: LlmRecord | SttRecord, kind: ProviderKind): '接続済み' | '未設定' | 'キーが必要' {
  const issues = kind === 'llm' ? validateLlmRecord(r as LlmRecord) : validateSttRecord(r as SttRecord)
  if (issues.length === 0) return '接続済み'
  return issues.every((i) => i.field.endsWith('.apiKey')) ? 'キーが必要' : '未設定'
}

/** Storage abstraction so tests do not need the bridge (bridge.getLocalStorage/setLocalStorage). */
export interface KeyValueStore {
  dashboard?: import('./dashboard-storage').DashboardStorage
  get(key: string, options?: { verifyOnly: true }): Promise<string>
  /** A full reset must still be pending at the instant the bridge write starts. */
  set(key: string, value: string, options?: { reset?: true; stillPending?: () => Promise<boolean> }): Promise<boolean>
}

export const SETTINGS_STORAGE_KEY = 'g2lc.settings.v2'

export function validResetId(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,10}(-\d{1,10}){3}$/.test(value)
}

export function newResetId(): string {
  return crypto.getRandomValues(new Uint32Array(4)).join('-')
}

/** All other fields fall back to defaults, and the next ordinary save removes the marker. */
export function resetDocument(id: string): string {
  return JSON.stringify({ version: 2, resetId: id })
}

export function containsIntegrationKey(value: string, settings: Settings) {
  return (
    (!!settings.digest &&
      (value.includes(settings.digest.connection.apiKey) || value.includes(settings.digest.connection.pin))) ||
    (!!settings.chesly && value.includes(settings.chesly.apiKey)) ||
    (!!settings.home && value.includes(settings.home.apiKey)) ||
    (!!settings.caldav && caldavForms(settings.caldav.apiKey).some((form) => value.includes(form))) ||
    (!!settings.todoist && value.includes(settings.todoist.apiKey)) ||
    Object.values(settings.bookmarks).some((row) => row && value.includes(row.apiKey))
  )
}
export function obsidianKeyConflict(token: string, settings: Settings) {
  return matchesStoredKey({ ...settings, obsidian: null }, (key) => key.includes(token) || token.includes(key))
}
function conflictingObsidianKey(s: Settings) {
  return !!s.obsidian && obsidianKeyConflict(s.obsidian.apiKey, s)
}
export function davKeyConflict(password: string, settings: Settings) {
  return matchesStoredKey({ ...settings, webdav: null }, (key) =>
    [password, btoa('g2:' + password)].some((v) => key.includes(v) || v.includes(key)),
  )
}
function conflictingDavKey(s: Settings) {
  return !!s.webdav && davKeyConflict(s.webdav.apiKey, s)
}
function caldavForms(password: string) {
  const encoded = btoa('g2:' + password)
  return [password, encoded, encoded.replace(/=+$/, '')]
}
export function caldavKeyConflict(password: string, settings: Settings) {
  const forms = caldavForms(password)
  return matchesStoredKey(
    { ...settings, caldav: null },
    (key) => !!key && forms.some((form) => form.includes(key) || key.includes(form)),
  )
}
export function homeKeyConflict(token: string, settings: Settings) {
  return matchesStoredKey({ ...settings, home: null }, (key) => !!key && (key.includes(token) || token.includes(key)))
}
export function unsafeCheslyOwner(owner: z.infer<typeof cheslyOwner>, s: Settings) {
  // key_ may identify the key record itself. Still inspect the suffix for embedded credentials.
  return [owner.user, owner.key].some(
    (v) => containsStoredKey(v, s) || SECRET_FORMATS.some((re) => v.replace(/^key_/, '').search(re) >= 0),
  )
}
function unsafeDigest(s: Settings) {
  if (!s.digest) return false
  const { apiKey, pin } = s.digest.connection
  const rest = { ...s, digest: null }
  return (
    transientKeyConflict(apiKey, rest) ||
    transientKeyConflict(pin, rest) ||
    [...s.llmProviders, ...s.sttProviders, ...s.agents].some(({ endpoint }) => {
      const url = endpoint.baseUrl
      if (url.includes(pin) || url.includes(apiKey)) return true
      try {
        const decoded = decodeURIComponent(url)
        return decoded.includes(pin) || decoded.includes(apiKey)
      } catch {
        return false
      }
    })
  )
}
function unsafeChesly(s: Settings) {
  const c = s.chesly
  return !!c && (transientKeyConflict(c.apiKey, { ...s, chesly: null }) || unsafeCheslyOwner(c.owner, s))
}
function unsafeHome(s: Settings) {
  const record = s.home
  return (
    !!record &&
    (homeKeyConflict(record.apiKey, s) ||
      record.devices.some(({ label, entity }) =>
        [label, entity].some((v) => containsCredential(v, s) || containsCredential(v.normalize('NFKC'), s)),
      ))
  )
}
export function todoistKeyConflict(token: string, settings: Settings) {
  return matchesStoredKey(
    { ...settings, todoist: null },
    (key) => !!key && (key.includes(token) || token.includes(key)),
  )
}
export function githubKeyConflict(token: string, settings: Settings) {
  return matchesStoredKey({ ...settings, github: null }, (key) => token.includes(key) || key.includes(token))
}
function conflictingGithubKey(settings: Settings) {
  const row = settings.github
  return (
    !!row &&
    (githubKeyConflict(row.apiKey, settings) ||
      [row.destination.owner, row.destination.repo, row.destination.branch].some((x) =>
        containsCredential(x, settings),
      ))
  )
}
function conflictingBookmarkKey(settings: Settings) {
  return Object.values(settings.bookmarks).some(
    (row) =>
      row &&
      (SECRET_FORMATS.some((pattern) => row.apiKey.search(pattern) >= 0) ||
        matchesStoredKey(
          { ...settings, bookmarks: { ...settings.bookmarks, [row.service]: null } },
          (key) => key.includes(row.apiKey) || row.apiKey.includes(key),
        )),
  )
}

export class UnreadableSettings extends Error {}

/** A broken document is not an empty store. Keep §8's field-level recovery for valid objects. */
function decodeSettings(raw: string): Settings {
  let json: unknown
  try {
    json = raw ? JSON.parse(raw) : {}
  } catch {
    throw new UnreadableSettings()
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new UnreadableSettings()
  const parsed = SettingsSchema.safeParse(json)
  if (
    !parsed.success ||
    unsafeDigest(parsed.data) ||
    unsafeChesly(parsed.data) ||
    unsafeHome(parsed.data) ||
    (parsed.data.caldav && caldavKeyConflict(parsed.data.caldav.apiKey, parsed.data)) ||
    conflictingBookmarkKey(parsed.data) ||
    (parsed.data.todoist && todoistKeyConflict(parsed.data.todoist.apiKey, parsed.data)) ||
    conflictingGithubKey(parsed.data) ||
    conflictingObsidianKey(parsed.data) ||
    conflictingDavKey(parsed.data)
  )
    throw new UnreadableSettings()
  if (parsed.data.privateMode) parsed.data.debugLog = false
  if (!parsed.data.agents.some((a) => a.id === parsed.data.askAgentId)) parsed.data.askAgentId = null
  return parsed.data
}

/** Tolerant parser for defaults and imports. Never used to recover a failed storage read. */
export function parseSettings(raw: string): Settings {
  try {
    return decodeSettings(raw)
  } catch {
    return SettingsSchema.parse({})
  }
}

export async function loadSettings(store: KeyValueStore, options?: { verifyOnly: true }): Promise<Settings> {
  return decodeSettings(await store.get(SETTINGS_STORAGE_KEY, options))
}

/** Whether another record can be added to this list (UI disables 追加 otherwise). */
export function canAddRecord(s: Settings, kind: ProviderKind): boolean {
  return (kind === 'llm' ? s.llmProviders : s.sttProviders).length < MAX_RECORDS
}

/**
 * Refuses (throws, store untouched) when parsing would lose or alter any provider record,
 * so a bad in-memory state can never overwrite saved credentials with fallbacks.
 */
export async function saveSettings(store: KeyValueStore, s: Settings, active?: () => boolean): Promise<void> {
  if (!searchSchema.safeParse(s.search).success) throw new Error('ウェブ検索の設定を確認してください。')
  if (!bookmarkSettings.safeParse(s.bookmarks).success || conflictingBookmarkKey(s))
    throw Error('ブックマークの設定を確認してください。')
  if (!obsidianRecord.nullable().safeParse(s.obsidian).success || conflictingObsidianKey(s))
    throw Error('Obsidianの接続設定と専用トークンを確認してください。')
  if (!davRecord.nullable().safeParse(s.webdav).success || conflictingDavKey(s))
    throw Error('WebDAVの接続設定と専用パスワードを確認してください。')
  if (!digestRecord.nullable().safeParse(s.digest).success || unsafeDigest(s))
    throw Error('朝メールの接続設定を確認してください。')
  if (!cheslyRecord.nullable().safeParse(s.chesly).success || unsafeChesly(s))
    throw Error('Chesly の接続設定を確認してください。')
  if (!homeRecord.nullable().safeParse(s.home).success || unsafeHome(s))
    throw Error('Home Assistant の接続設定と機器を確認してください。')
  if (!caldavRecord.nullable().safeParse(s.caldav).success || (s.caldav && caldavKeyConflict(s.caldav.apiKey, s)))
    throw Error('CalDAVの接続設定と専用パスワードを確認してください。')
  if (!todoistRecord.nullable().safeParse(s.todoist).success || (s.todoist && todoistKeyConflict(s.todoist.apiKey, s)))
    throw Error('Todoistの接続設定と専用トークンを確認してください。')
  if (!githubRecord.nullable().safeParse(s.github).success || conflictingGithubKey(s))
    throw Error('GitHubの接続設定と専用トークンを確認してください。')
  if (!hindsightRecord.nullable().safeParse(s.hindsight).success) throw Error('Hindsightの接続設定を確認してください。')
  if (!scriptServiceRecord.nullable().safeParse(s.scriptService)) throw new Error('台本転送の設定を確認してください。')
  if (!audienceRecord.nullable().safeParse(s.audience)) throw new Error('質問受付の設定を確認してください。')
  if (!mailRecord.nullable().safeParse(s.mail)) throw new Error('通知メールの設定を確認してください。')
  if (
    !calendarRecord.safeParse(s.googleTasks).success ||
    (s.googleTasks && [s.onedrive?.envelope, s.drive?.envelope, s.calendar?.envelope].includes(s.googleTasks.envelope))
  )
    throw Error('Google Tasksの連携情報を確認してください。')
  if (
    !calendarRecord.safeParse(s.onedrive).success ||
    (s.onedrive && [s.drive?.envelope, s.calendar?.envelope].includes(s.onedrive.envelope))
  )
    throw Error('OneDriveの連携情報を確認してください。')
  if (!calendarRecord.safeParse(s.drive).success || (s.drive && s.calendar && s.drive.envelope === s.calendar.envelope))
    throw Error('ドライブの連携情報を確認してください。')
  if (!calendarRecord.safeParse(s.calendar).success) throw new Error('カレンダーの連携情報を確認してください。')
  const parsed = SettingsSchema.parse(s)
  if (parsed.privateMode) parsed.debugLog = false
  const same = <X>(a: readonly X[], b: readonly X[]) => JSON.stringify(a) === JSON.stringify(b)
  const norm = (xs: readonly { id: string }[], schema: z.ZodType) => xs.map((x) => schema.parse(x))
  if (
    !same(parsed.commands, s.commands) ||
    s.agents.length > MAX_RECORDS ||
    !same(parsed.agents, norm(s.agents, agentRecord)) ||
    new Set(s.agents.map((a) => a.id)).size !== s.agents.length ||
    parsed.defaultAgentId !== s.defaultAgentId ||
    parsed.askAgentId !== s.askAgentId ||
    s.llmProviders.length > MAX_RECORDS ||
    s.sttProviders.length > MAX_RECORDS ||
    !same(parsed.llmProviders, norm(s.llmProviders, LlmRecordSchema)) ||
    !same(parsed.sttProviders, norm(s.sttProviders, SttRecordSchema))
  )
    throw new Error('settings rejected: provider records invalid')
  // Leave the default order open to tools introduced in a future release.
  const hub = same(parsed.hub.tools, defaultHubTools) ? { ...parsed.hub, tools: undefined } : parsed.hub
  const text = JSON.stringify({ ...parsed, hub })
  const ok = active
    ? active() && (await store.set(SETTINGS_STORAGE_KEY, text, { stillPending: async () => active() }))
    : await store.set(SETTINGS_STORAGE_KEY, text)
  if (!ok) throw new Error('設定を保存できませんでした。アプリを開き直してください。')
}

/** Settings with every key replaced, for debug export / logs. */
export function withoutKeys(s: Settings): Settings {
  const strip = <T extends { endpoint: Endpoint }>(r: T): T => ({
    ...r,
    endpoint: { ...r.endpoint, apiKey: r.endpoint.apiKey ? '***' : '' },
  })
  return {
    ...s,
    commands: [],
    agents: [],
    memoryConsent: undefined,
    defaultAgentId: null,
    askAgentId: null,
    bookmarks: { raindrop: null, karakeep: null },
    obsidian: null,
    webdav: null,
    github: null,
    hindsight: null,
    scriptService: null,
    audience: null,
    mail: null,
    calendar: null,
    todoist: null,
    digest: null,
    chesly: null,
    home: null,
    caldav: null,
    googleTasks: null,
    onedrive: null,
    drive: null,
    weather: null,
    search: { ...s.search, tavily: strip({ endpoint: s.search.tavily }).endpoint },
    llmProviders: s.llmProviders.map(strip),
    sttProviders: s.sttProviders.map(strip),
  }
}

// Long model identifiers are common. Keep all stored-key and explicit credential checks.
export function unsafeModelLabel(text: string, settings?: Settings) {
  return (
    hasDedicatedKey(text) ||
    (!!settings && containsStoredKey(text, settings)) ||
    /(?:^|[^0-9a-f])[0-9a-f]{40}(?![0-9a-f])/i.test(text) ||
    SECRET_FORMATS.some((re) => text.search(re) >= 0)
  )
}

export function unsafeSpeechModel(r: SttRecord, settings?: Settings) {
  return unsafeModelLabel(r.model, settings) || (!!r.endpoint.apiKey && r.model.includes(r.endpoint.apiKey))
}

/** Replace every configured key in `text`, and anything key-shaped, with "***". */
export function redact(text: string, s: Settings): string {
  // Detect against the original. A stored key can overlap another key or a Bearer prefix.
  let mask: Uint8Array | undefined
  function hide(start: number, length: number) {
    mask ??= new Uint8Array(text.length)
    mask.fill(1, start, start + length)
  }
  const keys = new Set([...s.llmProviders, ...s.sttProviders].map((r) => r.endpoint.apiKey))
  keys.add(s.search.tavily.apiKey)
  for (const agent of s.agents) {
    keys.add(agent.endpoint.apiKey)
    if (agent.device) keys.add(agent.device.d)
  }
  for (const record of Object.values(s.bookmarks)) if (record) keys.add(record.apiKey)
  if (s.obsidian) keys.add(s.obsidian.apiKey)
  if (s.webdav) {
    keys.add(s.webdav.apiKey)
    keys.add(btoa('g2:' + s.webdav.apiKey))
  }
  if (s.digest) {
    keys.add(s.digest.connection.apiKey)
    keys.add(s.digest.connection.pin)
  }
  if (s.chesly) keys.add(s.chesly.apiKey)
  if (s.home) keys.add(s.home.apiKey)
  if (s.caldav) for (const key of caldavForms(s.caldav.apiKey)) keys.add(key)
  if (s.todoist) keys.add(s.todoist.apiKey)
  if (s.github) keys.add(s.github.apiKey)
  if (s.hindsight) keys.add(s.hindsight.apiKey)
  if (s.scriptService) keys.add(s.scriptService.apiKey)
  if (s.audience) keys.add(s.audience.apiKey)
  if (s.mail) keys.add(s.mail.apiKey)
  if (s.googleTasks) keys.add(s.googleTasks.envelope)
  if (s.onedrive) keys.add(s.onedrive.envelope)
  if (s.drive) keys.add(s.drive.envelope)
  if (s.calendar) keys.add(s.calendar.envelope)
  for (const key of keys) {
    if (!key) continue
    for (let i = text.indexOf(key); i !== -1; i = text.indexOf(key, i + 1)) hide(i, key.length)
  }
  for (const re of KEY_SHAPED) {
    for (const match of text.matchAll(re)) hide(match.index, match[0].length)
  }
  if (!mask) return text
  let out = '',
    from = 0
  for (let i = mask.indexOf(1); i !== -1; i = mask.indexOf(1, from)) {
    out += text.slice(from, i) + '***'
    from = mask.indexOf(0, i)
    if (from === -1) return out
  }
  return out + text.slice(from)
}

export function containsCredential(value: string, settings: Settings) {
  return redact(value, settings) !== value || containsStoredKey(value, settings)
}

function matchesStoredKey(settings: Settings, matches: (key: string) => boolean) {
  const tavily = settings.search.tavily.apiKey
  return (
    settings.agents.some(
      (a) => (!!a.endpoint.apiKey && matches(a.endpoint.apiKey)) || (!!a.device && matches(a.device.d)),
    ) ||
    Object.values(settings.bookmarks).some((record) => !!record && matches(record.apiKey)) ||
    (!!settings.obsidian && matches(settings.obsidian.apiKey)) ||
    (!!settings.webdav && (matches(settings.webdav.apiKey) || matches(btoa('g2:' + settings.webdav.apiKey)))) ||
    (!!settings.digest && (matches(settings.digest.connection.apiKey) || matches(settings.digest.connection.pin))) ||
    (!!settings.chesly && matches(settings.chesly.apiKey)) ||
    (!!settings.home && matches(settings.home.apiKey)) ||
    (!!settings.caldav && caldavForms(settings.caldav.apiKey).some(matches)) ||
    (!!settings.todoist && matches(settings.todoist.apiKey)) ||
    (!!settings.github && matches(settings.github.apiKey)) ||
    (!!settings.hindsight && matches(settings.hindsight.apiKey)) ||
    (!!settings.scriptService && matches(settings.scriptService.apiKey)) ||
    (!!settings.audience && matches(settings.audience.apiKey)) ||
    (!!settings.mail && matches(settings.mail.apiKey)) ||
    (!!settings.googleTasks && matches(settings.googleTasks.envelope)) ||
    (!!settings.onedrive && matches(settings.onedrive.envelope)) ||
    (!!settings.drive && matches(settings.drive.envelope)) ||
    (!!settings.calendar && matches(settings.calendar.envelope)) ||
    (tavily.length > 0 && matches(tavily)) ||
    [...settings.llmProviders, ...settings.sttProviders].some(
      ({ endpoint: { apiKey } }) => apiKey.length > 0 && matches(apiKey),
    )
  )
}

export function transientKeyConflict(token: string, settings: Settings) {
  return matchesStoredKey(settings, (key) => !!key && (key.includes(token) || token.includes(key)))
}
export function containsStoredKey(value: string, settings: Settings) {
  return matchesStoredKey(settings, (key) => value.includes(key))
}

// §84 stores JSON string literals. CSV retains the doubled quote in a quoted field.
export function documentCredential(value: string, settings: Settings) {
  return containsCredential(value, settings) || escapedStoredKey(value, settings)
}
export function escapedStoredKey(value: string, settings: Settings) {
  return matchesStoredKey(settings, (key) => {
    const escaped = JSON.stringify(key).slice(1, -1)
    return (
      (escaped !== key && value.includes(escaped)) || (key.includes('"') && value.includes(key.replaceAll('"', '""')))
    )
  })
}

export type { LlmApiStyle, StructuredOutput }
