import { expect, it } from 'vitest'
import { projectTemplates, readTemplates } from '../src/backup-templates'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { initialRecapSettings, type RecapSettings, templates } from '../src/recap'

const modes = new Set(['conversation', crypto.randomUUID()])
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const t = { id: crypto.randomUUID(), name: '合成の整理', category: '自作', version: 3, guidance: '結論を先に書く' }
const prefs: RecapSettings = {
  ...initialRecapSettings,
  version: 92,
  custom: [t],
  defaults: [...modes, 'removed'].map((modeId, i) => ({
    modeId,
    style: '標準',
    templateId: i === 0 ? t.id : 'general',
  })),
}
it('counts obsolete mode defaults and keeps independent mode choices', () => {
  const { portable, removed } = projectTemplates(prefs, modes, settings)
  expect(removed).toBe(1)
  expect(portable.version).toBe(1)
  expect(portable.custom).toEqual([t])
  expect(portable.defaults).toEqual(prefs.defaults.slice(0, 2))
  expect(() => readTemplates({ ...portable, defaults: prefs.defaults }, modes, settings)).toThrow()
})
it('refuses collisions, credentials and dangling template choices', () => {
  const { portable } = projectTemplates(prefs, modes, settings)
  for (const custom of [
    [],
    [t, t],
    [{ ...t, name: templates[0]!.name }],
    [t, { ...t, id: crypto.randomUUID(), name: `${t.name} ` }],
    [{ ...t, guidance: 'Bearer test-only' }],
  ])
    expect(() => readTemplates({ ...portable, custom }, modes, settings)).toThrow()
  expect(() =>
    readTemplates({ ...portable, defaults: [...portable.defaults, ...portable.defaults] }, modes, settings),
  ).toThrow()
})
