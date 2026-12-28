import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { containsStoredKey, type Settings } from './config'
import { initialRecapSettings, type RecapSettings, styles, templates } from './recap'
import { validTemplate } from './recap-store'

const format = z.strictObject({
  version: z.literal(1),
  custom: z.array(
    z.strictObject({
      id: z.uuid(),
      category: z.literal('自作'),
      name: z.string().max(80),
      guidance: z.string().max(1200),
      version: z.int().positive(),
    }),
  ),
  defaults: z.array(
    z.strictObject({ modeId: z.string().min(1).max(64), templateId: z.string().min(1).max(64), style: z.enum(styles) }),
  ),
})
function invalid(): never {
  throw Error('invalid recap preferences')
}
export function readTemplates(value: unknown, modes: ReadonlySet<string>, settings: Settings) {
  const parsed = format.safeParse(value)
  if (!parsed.success) invalid()
  const { custom, defaults } = parsed.data
  const ids = new Set(templates.map((t) => t.id))
  const seen = new Set<string>()
  for (const t of custom) {
    if (
      ids.has(t.id) ||
      containsStoredKey(t.id, settings) ||
      backupCredential(t.name, settings) ||
      backupCredential(t.guidance, settings) ||
      !validTemplate(t, { ...initialRecapSettings, custom }, t.id)
    )
      invalid()
    ids.add(t.id)
  }
  for (const { modeId, templateId } of defaults) {
    if (
      seen.has(modeId) ||
      !modes.has(modeId) ||
      !ids.has(templateId) ||
      containsStoredKey(modeId, settings) ||
      containsStoredKey(templateId, settings)
    )
      invalid()
    seen.add(modeId)
  }
  return parsed.data
}
export function projectTemplates(prefs: RecapSettings, modes: ReadonlySet<string>, settings: Settings) {
  const defaults = prefs.defaults
    .filter((d) => modes.has(d.modeId))
    .map(({ modeId, templateId, style }) => ({ modeId, templateId, style }))
  const custom = prefs.custom.map(({ id, name, category, guidance, version }) => ({
    id,
    name,
    category,
    guidance,
    version,
  }))
  return {
    portable: readTemplates({ version: 1, custom, defaults }, modes, settings),
    removed: prefs.defaults.length - defaults.length,
  }
}
