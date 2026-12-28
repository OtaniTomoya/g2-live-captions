import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { containsStoredKey, hubTools, type Settings } from './config'
import { CUE_TYPES, isCaptionsOnly, ModeSchema, QUICK_ACTION_MAX, QuickActionSchema, TRANSLATE_ID } from './modes'

const width = z.enum(['narrow', 'medium', 'wide'])
const display = z.strictObject({
  cueWidth: width,
  captionWidth: width,
  transcriptStrip: z.boolean(),
  cueHoldSec: z.int().min(5).max(120),
  clearAfterQuietSec: z.union([z.literal(0), z.literal(5), z.literal(10), z.literal(30)]),
  hideOwnWords: z.boolean(),
  quietCues: z.boolean(),
})
const hub = z.strictObject({
  style: z.enum(['modes', 'text', 'cards', 'plain']),
  blank: z.boolean(),
  hour12: z.boolean(),
  dayFirst: z.boolean(),
  tools: z
    .array(z.enum(hubTools))
    .min(1)
    .max(hubTools.length)
    .refine((ids) => new Set(ids).size === ids.length),
})
// Explicit projection so new mode fields never become portable by default.
const mode = ModeSchema.in
  .pick({
    id: true,
    name: true,
    category: true,
    purpose: true,
    silencePrompt: true,
    recapIntervalMin: true,
    outputLanguage: true,
    noSave: true,
    builtin: true,
    order: true,
  })
  .extend({
    cueTypes: z.record(z.enum(CUE_TYPES), z.boolean()),
    quickActions: z
      .array(QuickActionSchema.strict())
      .max(QUICK_ACTION_MAX)
      .refine((actions) => new Set(actions.map((a) => a.id)).size === actions.length),
  })
  .strict()
const format = z.strictObject({
  version: z.literal(1),
  appearance: z.enum(['light', 'dark', 'auto']),
  display,
  hub,
  scriptHidePaused: z.boolean(),
  scriptDoubleExit: z.boolean(),
  modes: z.array(mode).refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length),
})
export function projectPreferences(settings: Settings, rows: readonly unknown[]) {
  const { appearance, scriptHidePaused, scriptDoubleExit } = settings
  const { cueWidth, captionWidth, transcriptStrip, cueHoldSec, clearAfterQuietSec, hideOwnWords, quietCues } =
    settings.display
  const { style, blank, hour12, dayFirst, tools } = settings.hub
  const modes = rows.map((row) => {
    const parsed = ModeSchema.safeParse(row)
    if (!parsed.success) throw Error('invalid mode')
    const {
      id,
      name,
      category,
      purpose,
      cueTypes,
      silencePrompt,
      recapIntervalMin,
      quickActions,
      outputLanguage,
      noSave,
      builtin,
      order,
    } = parsed.data
    return {
      id,
      name,
      category,
      purpose,
      cueTypes,
      silencePrompt,
      recapIntervalMin,
      quickActions,
      outputLanguage,
      noSave,
      builtin,
      order,
    }
  })
  return readPreferences(
    {
      version: 1,
      appearance,
      scriptHidePaused,
      scriptDoubleExit,
      display: { cueWidth, captionWidth, transcriptStrip, cueHoldSec, clearAfterQuietSec, hideOwnWords, quietCues },
      hub: { style, blank, hour12, dayFirst, tools },
      modes,
    },
    settings,
  ).portable
}

export function readPreferences(value: unknown, settings: Settings) {
  const result = format.safeParse(value)
  if (!result.success) throw Error('invalid preferences')
  const encoded = JSON.stringify(result.data, (field, item: unknown) => {
    // Generated modes and actions use UUIDs. Only their id fields can omit
    // the generic long-token check. Never exempt an actual stored key.
    if (field === 'id' && typeof item === 'string' && z.uuidv4().safeParse(item).success) {
      if (containsStoredKey(item, settings)) throw Error('invalid preferences')
      return null
    }
    if (typeof item === 'string' && backupCredential(item, settings)) throw Error('invalid preferences')
    return item
  })
  if (backupCredential(encoded, settings) || containsStoredKey(JSON.stringify(result.data), settings))
    throw Error('invalid preferences')
  const portable = result.data
  const modes = portable.modes.map((m) => {
    const parsed = ModeSchema.safeParse({ ...m, prepNote: '', namedLookup: false, useReferences: false })
    if (!parsed.success || parsed.data.id === TRANSLATE_ID || isCaptionsOnly(parsed.data)) throw Error('invalid mode')
    return parsed.data
  })
  return { portable, modes }
}
