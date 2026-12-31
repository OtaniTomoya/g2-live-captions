/**
 * Packaged provider presets (SPEC §8). The network whitelist in app.json must equal WHITELIST
 * (enforced by test/providers.test.ts). Adding an origin = edit here + app.json + repack.
 */
export type StructuredOutput = 'json_schema' | 'json_object' | 'prompt'
export type LlmApiStyle = 'chat' | 'responses'

export interface LlmPreset {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly apiStyle: LlmApiStyle
  readonly structuredOutput: StructuredOutput
}

export interface SttPreset {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
}

export const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai'
export const GEMINI_SPEECH_MODEL = 'gemini-3.1-flash-lite'

export const LLM_PRESETS: readonly LlmPreset[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiStyle: 'chat',
    structuredOutput: 'json_schema',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiStyle: 'chat',
    structuredOutput: 'json_schema',
  },
  {
    id: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiStyle: 'chat',
    structuredOutput: 'json_object',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiStyle: 'chat',
    structuredOutput: 'json_object',
  },
  {
    id: 'together',
    name: 'Together AI',
    baseUrl: 'https://api.together.xyz/v1',
    apiStyle: 'chat',
    structuredOutput: 'json_object',
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    apiStyle: 'chat',
    structuredOutput: 'json_object',
  },
  { id: 'xai', name: 'xAI', baseUrl: 'https://api.x.ai/v1', apiStyle: 'chat', structuredOutput: 'json_schema' },
  {
    id: 'gemini',
    name: 'Google Gemini',
    baseUrl: GEMINI_URL,
    apiStyle: 'chat',
    structuredOutput: 'json_schema',
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiStyle: 'chat',
    structuredOutput: 'prompt',
  },
]

export const REALTIME_URL = 'wss://api.openai.com/v1/realtime'
export const REALTIME_MODEL = 'gpt-live-transcribe'
export function deepgramOrigin(origin: string | null) {
  return origin === 'wss://api.deepgram.com' || origin === 'https://api.deepgram.com'
}
export const SONIOX_ORIGIN = 'wss://stt-rt.soniox.com'
export const SONIOX_URL = SONIOX_ORIGIN + '/transcribe-websocket'
// https://docs.soniox.com/stt/concepts/supported-languages
export const SONIOX_LANGUAGES =
  'af sq ar az eu be bn bs bg ca zh hr cs da nl en et fi fr gl de el gu he hi hu is id it ja kn kk ko lv lt mk ms ml mr no fa pl pt pa ro ru sr sk sl es su sw sv tl ta te th tr uk ur uz vi cy'.split(
    ' ',
  )
export const STT_PRESETS: readonly SttPreset[] = [
  { id: 'deepgram', name: 'Deepgram', baseUrl: 'wss://api.deepgram.com/v1' },
  { id: 'soniox', name: 'Soniox', baseUrl: SONIOX_URL },
  { id: 'realtime', name: 'OpenAI Realtime', baseUrl: REALTIME_URL },
  { id: 'gemini-speech', name: 'Google Gemini', baseUrl: GEMINI_URL },
]

/** Preset id for user-entered base URLs (still must be on a whitelisted origin). */
export const CUSTOM_PRESET_ID = 'custom'

const originOfUrl = (u: string): string => new URL(u).origin

/** Origins an LLM record may use. */
export const LLM_ORIGINS: ReadonlySet<string> = new Set(LLM_PRESETS.map((p) => originOfUrl(p.baseUrl)))
/** Allowed STT base URLs by origin. The Gemini speech and generation origins coincide. Validate the record and path as well. */
export const STT_ORIGINS: ReadonlySet<string> = new Set([
  ...STT_PRESETS.map((p) => originOfUrl(p.baseUrl)),
  'https://api.deepgram.com',
])
export const WIKIDATA = 'https://www.wikidata.org'
export const COMMONS = 'https://commons.wikimedia.org'
export const THUMB = 'https://thumb.wikimedia.org'
export const UPLOAD = 'https://upload.wikimedia.org'
export const PORTRAIT_ORIGINS: ReadonlySet<string> = new Set([WIKIDATA, COMMONS, UPLOAD, THUMB])
export const GEOCODING = 'https://geocoding-api.open-meteo.com'
export const MODEL_ORIGINS = ['https://huggingface.co', 'https://us.aws.cdn.hf.co'] as const
export const FORECAST = 'https://api.open-meteo.com'
export const TAVILY = 'https://api.tavily.com'
/** Private builds only. Add the same HTTPS origins to app.json. */
export const SEARXNG_ORIGINS: ReadonlySet<string> = new Set<string>()
// §96 private builds add one dedicated HTTPS origin here and in app.json.
export const SPEECH_SERVERS: ReadonlySet<string> = new Set<string>()
export const speechOrigin = () => appService(SPEECH_SERVERS)
export function sttPresets(): readonly SttPreset[] {
  const origin = speechOrigin()
  return origin
    ? [...STT_PRESETS, { id: 'hosted', name: '自分の音声認識サーバー', baseUrl: origin + '/v1' }]
    : STT_PRESETS
}
export const GRAPH_ORIGIN = 'https://graph.microsoft.com'
export const GITHUB_ORIGIN = 'https://api.github.com'
export const CHESLY_API = 'https://api.chesly.app'
export const TESSIE_API = 'https://api.tessie.com'
export const TODOIST_API = 'https://api.todoist.com'
export const TASKS_API = 'https://tasks.googleapis.com'
export const TASKS_WORKERS: ReadonlySet<string> = new Set<string>()
export const tasksOrigin = () => appService(TASKS_WORKERS)
export const DOCS_ORIGIN = 'https://docs.googleapis.com'
export const ONEDRIVE_WORKERS: ReadonlySet<string> = new Set<string>()
export const oneDriveOrigin = () => appService(ONEDRIVE_WORKERS)
export const DRIVE_WORKERS: ReadonlySet<string> = new Set<string>()
export const driveOrigin = () => appService(DRIVE_WORKERS)
export const CALENDAR_WORKERS: ReadonlySet<string> = new Set<string>()
export const CALENDAR_GOOGLE = ['https://www.googleapis.com', 'https://oauth2.googleapis.com']
function host(value: string) {
  return URL.canParse(value) ? new URL(value).hostname.replace(/\.+$/, '') : ''
}
function reserved(value: string, origins: Iterable<string>) {
  const name = host(value)
  return Array.from(origins).some((o) => host(o) === name)
}
export const DIGEST_WORKERS: ReadonlySet<string> = new Set<string>()
export const digestOrigin = () => appService(DIGEST_WORKERS)
export const REMINDER_WORKERS: ReadonlySet<string> = new Set<string>()
export const AUDIENCE_WORKERS: ReadonlySet<string> = new Set<string>()
export const calendarOrigin = () => dedicated(CALENDAR_WORKERS)
export const ARCHIVE_WORKERS: ReadonlySet<string> = new Set<string>()
const RAINDROP_ORIGINS: ReadonlySet<string> = new Set(['https://api.raindrop.io'])
export const KARAKEEP_ORIGINS: ReadonlySet<string> = new Set<string>()
export const bookmarkOrigin = (service: 'raindrop' | 'karakeep') =>
  appService(service === 'raindrop' ? RAINDROP_ORIGINS : KARAKEEP_ORIGINS)
export const OBSIDIAN_ORIGINS: ReadonlySet<string> = new Set<string>()
export const obsidianOrigin = () => serviceHost(appService(OBSIDIAN_ORIGINS))
export const HOME_ASSISTANT_ORIGINS: ReadonlySet<string> = new Set<string>()
export const homeOrigin = () => serviceHost(appService(HOME_ASSISTANT_ORIGINS))
export const DASHBOARD_ORIGINS: ReadonlySet<string> = new Set<string>()
export const dashboardSite = () => serviceHost(dedicated(DASHBOARD_ORIGINS))
export const dashboardOrigin = () => serviceHost(appService(DASHBOARD_ORIGINS))
export const CALDAV_ORIGINS: ReadonlySet<string> = new Set<string>()
export const caldavOrigin = () => serviceHost(appService(CALDAV_ORIGINS))
export const WEBDAV_ORIGINS: ReadonlySet<string> = new Set<string>()
export const webdavOrigin = () => serviceHost(appService(WEBDAV_ORIGINS))
export const HINDSIGHT_ORIGINS: ReadonlySet<string> = new Set<string>()
export const hindsightOrigin = () => serviceHost(appService(HINDSIGHT_ORIGINS))
export const BACKUP_WORKERS: ReadonlySet<string> = new Set<string>()
export const archiveOrigin = () => serviceHost(appService(ARCHIVE_WORKERS))
export const backupOrigin = () => serviceHost(appService(BACKUP_WORKERS))
export const PHOTO_WORKERS: ReadonlySet<string> = new Set<string>()
export function shortcutOrigin() {
  const site = appService(PHOTO_WORKERS)
  return serviceHost(site)
}
export const SCRIPT_WORKERS: ReadonlySet<string> = new Set<string>()
export const SLIDE_WORKERS: ReadonlySet<string> = new Set<string>()
export function slideSocketUrl() {
  return relayUrl(appService(SLIDE_WORKERS), 'slides')
}
export function presenterSocketUrl() {
  return relayUrl(dedicated(SLIDE_WORKERS), 'slides')
}
export const BROWSER_AUDIO: boolean = false
export const BROWSER_EMAIL: boolean = false
export const BROWSER_WORKERS: ReadonlySet<string> = new Set<string>()
export const browserSocketUrl = () => relayUrl(appService(BROWSER_WORKERS), 'browser')
export const extensionSocketUrl = () => relayUrl(dedicated(BROWSER_WORKERS), 'browser')
function serviceHost(site: string | undefined) {
  if (
    !site ||
    !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(site) ||
    site.endsWith('.localhost')
  )
    return
  return site
}
function relayUrl(site: string | undefined, path: 'slides' | 'browser') {
  const valid = serviceHost(site)
  return valid && valid.replace('https:', 'wss:') + '/' + path
}
export const scriptOrigin = () => appService(SCRIPT_WORKERS)
export const audienceOrigin = () => appService(AUDIENCE_WORKERS)
export function reminderOrigin() {
  return appService(REMINDER_WORKERS)
}
function appService(workers: ReadonlySet<string>) {
  const target = dedicated(workers)
  const here = globalThis.origin
  if (
    target &&
    here?.startsWith('https://') &&
    URL.canParse(here) &&
    new URL(here).origin === here &&
    !reserved(target, [here])
  )
    return target
}
export const AGENT_ORIGINS: Record<'hermes' | 'openclaw' | 'model', ReadonlySet<string>> = {
  hermes: new Set<string>(),
  openclaw: new Set<string>(),
  model: new Set<string>(),
}
const agentOrigins = () => Object.values(AGENT_ORIGINS).flatMap((set) => [...set])
export function agentBases(kind: keyof typeof AGENT_ORIGINS) {
  const publicBases = kind === 'model' ? LLM_PRESETS.filter((p) => p.apiStyle === 'chat').map((p) => p.baseUrl) : []
  const here = globalThis.origin
  if (!here?.startsWith('https://') || !URL.canParse(here) || new URL(here).origin !== here) return publicBases
  const privateBases = [...AGENT_ORIGINS[kind]]
    .filter(
      (value) =>
        isolated(value, AGENT_ORIGINS[kind]) &&
        !reserved(value, [here]) &&
        agentOrigins().filter((x) => host(x) === host(value)).length === 1,
    )
    .map((value) => value + '/v1')
  return [...publicBases, ...privateBases]
}
function dedicated(workers: ReadonlySet<string>) {
  const [value] = workers
  if (workers.size !== 1 || !value) return
  return isolated(value, workers)
}
function isolated(value: string, workers: ReadonlySet<string>) {
  if (!URL.canParse(value)) return
  const url = new URL(value)
  if (
    url.origin !== value ||
    url.protocol !== 'https:' ||
    url.hostname.endsWith('.') ||
    value.length > 255 ||
    reserved(value, [
      ...[
        SPEECH_SERVERS,
        TASKS_WORKERS,
        DRIVE_WORKERS,
        ONEDRIVE_WORKERS,
        CALENDAR_WORKERS,
        REMINDER_WORKERS,
        DIGEST_WORKERS,
        AUDIENCE_WORKERS,
        ARCHIVE_WORKERS,
        RAINDROP_ORIGINS,
        KARAKEEP_ORIGINS,
        OBSIDIAN_ORIGINS,
        HOME_ASSISTANT_ORIGINS,
        DASHBOARD_ORIGINS,
        CALDAV_ORIGINS,
        WEBDAV_ORIGINS,
        HINDSIGHT_ORIGINS,
        BACKUP_WORKERS,
        PHOTO_WORKERS,
        SCRIPT_WORKERS,
        SLIDE_WORKERS,
        BROWSER_WORKERS,
        ...Object.values(AGENT_ORIGINS),
      ]
        .filter((set) => set !== workers)
        .flatMap((set) => [...set]),
      ...CALENDAR_GOOGLE,
      GRAPH_ORIGIN,
      GITHUB_ORIGIN,
      TASKS_API,
      TODOIST_API,
      CHESLY_API,
      TESSIE_API,
      DOCS_ORIGIN,
      ...LLM_ORIGINS,
      ...STT_ORIGINS,
      TAVILY,
      GEOCODING,
      FORECAST,
      ...MODEL_ORIGINS,
      ...PORTRAIT_ORIGINS,
      ...SEARXNG_ORIGINS,
      'https://accounts.google.com',
    ])
  )
    return
  return value
}
export function allowedSearx(origin: string): boolean {
  return (
    SEARXNG_ORIGINS.has(origin) &&
    !reserved(origin, [
      ...MODEL_ORIGINS,
      ...CALENDAR_GOOGLE,
      GRAPH_ORIGIN,
      GITHUB_ORIGIN,
      TASKS_API,
      TODOIST_API,
      CHESLY_API,
      TESSIE_API,
      DOCS_ORIGIN,
      ...TASKS_WORKERS,
      ...DRIVE_WORKERS,
      ...ONEDRIVE_WORKERS,
      ...CALENDAR_WORKERS,
      ...REMINDER_WORKERS,
      ...DIGEST_WORKERS,
      ...AUDIENCE_WORKERS,
      ...ARCHIVE_WORKERS,
      ...RAINDROP_ORIGINS,
      ...KARAKEEP_ORIGINS,
      ...OBSIDIAN_ORIGINS,
      ...HOME_ASSISTANT_ORIGINS,
      ...DASHBOARD_ORIGINS,
      ...CALDAV_ORIGINS,
      ...WEBDAV_ORIGINS,
      ...HINDSIGHT_ORIGINS,
      ...BACKUP_WORKERS,
      ...PHOTO_WORKERS,
      ...SCRIPT_WORKERS,
      ...SLIDE_WORKERS,
      ...BROWSER_WORKERS,
      ...SPEECH_SERVERS,
      ...agentOrigins(),
      'https://accounts.google.com',
    ]) &&
    /^https:\/\/[^/\\?#@\s]+$/.test(origin) &&
    URL.canParse(origin) &&
    new URL(origin).origin === origin &&
    origin !== TAVILY &&
    origin !== GEOCODING &&
    origin !== FORECAST &&
    !PORTRAIT_ORIGINS.has(origin) &&
    !LLM_ORIGINS.has(origin) &&
    !STT_ORIGINS.has(origin) &&
    !STT_ORIGINS.has(origin.replace('https:', 'wss:'))
  )
}
/** Exactly the origins packaged in app.json. */
export function networkWhitelist(): readonly string[] {
  return [
    ...new Set([
      ...STT_ORIGINS,
      ...LLM_ORIGINS,
      TAVILY,
      GEOCODING,
      FORECAST,
      ...MODEL_ORIGINS,
      ...PORTRAIT_ORIGINS,
      ...SEARXNG_ORIGINS,
      ...CALENDAR_GOOGLE,
      GRAPH_ORIGIN,
      GITHUB_ORIGIN,
      TASKS_API,
      TODOIST_API,
      CHESLY_API,
      TESSIE_API,
      DOCS_ORIGIN,
      ...TASKS_WORKERS,
      ...DRIVE_WORKERS,
      ...ONEDRIVE_WORKERS,
      ...CALENDAR_WORKERS,
      ...REMINDER_WORKERS,
      ...DIGEST_WORKERS,
      ...AUDIENCE_WORKERS,
      ...ARCHIVE_WORKERS,
      ...RAINDROP_ORIGINS,
      ...KARAKEEP_ORIGINS,
      ...OBSIDIAN_ORIGINS,
      ...HOME_ASSISTANT_ORIGINS,
      ...DASHBOARD_ORIGINS,
      ...CALDAV_ORIGINS,
      ...WEBDAV_ORIGINS,
      ...HINDSIGHT_ORIGINS,
      ...BACKUP_WORKERS,
      ...PHOTO_WORKERS,
      ...SCRIPT_WORKERS,
      ...Array.from([...SLIDE_WORKERS, ...BROWSER_WORKERS], (origin) => origin.replace(/^https:/, 'wss:')),
      ...SPEECH_SERVERS,
      ...agentOrigins(),
      ...Array.from(AGENT_ORIGINS.openclaw, (origin) => origin.replace(/^https:/, 'wss:')),
    ]),
  ].sort()
}
export const WHITELIST = networkWhitelist()

export type ProviderKind = 'llm' | 'stt'

export function isAllowedOrigin(origin: string, kind: ProviderKind): boolean {
  if (kind === 'stt' && origin === speechOrigin()) return true
  return (kind === 'llm' ? LLM_ORIGINS : STT_ORIGINS).has(origin)
}

export function llmPreset(id: string): LlmPreset | undefined {
  return LLM_PRESETS.find((p) => p.id === id)
}

export function sttPreset(id: string): SttPreset | undefined {
  return sttPresets().find((p) => p.id === id)
}

/** User-facing (ja) error for a base URL outside the packaged whitelist (SPEC §8). */
export const NOT_WHITELISTED_MESSAGE = 'この接続先はアプリに登録されていません（追加にはアプリの再ビルドが必要）'
