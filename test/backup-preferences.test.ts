import { expect, it } from 'vitest'
import { projectPreferences, readPreferences } from '../src/backup-preferences'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { BUILTIN_MODES } from '../src/modes'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const mode = BUILTIN_MODES[0]!
it('round trips layout without grants, routes, commands or endpoints', () => {
  const route = { id: crypto.randomUUID(), revision: crypto.randomUUID(), consent: crypto.randomUUID() }
  const bookmark = {
    service: 'karakeep' as const,
    revision: crypto.randomUUID(),
    apiKey: 'synthetic-keeper-key',
    origin: 'https://keeper.invalid',
  }
  const portable = projectPreferences(
    { ...settings, bookmarks: { raindrop: null, karakeep: bookmark }, commands: ['private command'] },
    [
      {
        ...mode,
        vaultAuto: { mode: mode.id, consent: crypto.randomUUID() },
        cueAgent: route,
        actionAgent: route,
        namedLookup: true,
        useReferences: true,
        prepNote: 'old note',
      },
    ],
  )
  const text = JSON.stringify(portable)
  expect(portable).not.toHaveProperty('calendar')
  expect(portable).not.toHaveProperty('weather')
  expect(portable.hub.tools).toEqual(settings.hub.tools)
  for (const key of [
    'old note',
    'private command',
    route.id,
    bookmark.apiKey,
    bookmark.revision,
    bookmark.origin,
    'bookmarks',
    'llmProviders',
    'sttProviders',
    'privateMode',
    'liveLanguage',
  ])
    expect(text).not.toContain(key)
  const result = readPreferences(JSON.parse(text), settings)
  expect(result.modes[0]).toMatchObject({ id: mode.id, prepNote: '', namedLookup: false, useReferences: false })
  expect(result.modes[0]?.cueAgent).toBeUndefined()
  expect(result.modes[0]?.vaultAuto).toBeUndefined()
  expect(text).not.toContain('vaultAuto')
  expect(() =>
    readPreferences(
      { ...portable, modes: [{ ...portable.modes[0], vaultAuto: { mode: mode.id, consent: crypto.randomUUID() } }] },
      settings,
    ),
  ).toThrow()
  expect(result.portable.display.captionWidth).toBe(settings.display.captionWidth)
  expect(() => readPreferences({ ...portable, version: 2 }, settings)).toThrow()
  expect(() => readPreferences({ ...portable, modes: [{ ...portable.modes[0], cueAgent: route }] }, settings)).toThrow()
})
it('refuses credentials in mode text and duplicate mode identifiers', () => {
  const local = structuredClone(settings)
  local.llmProviders[0]!.endpoint.apiKey = 'synthetic credential'
  expect(() => projectPreferences(local, [{ ...mode, purpose: 'synthetic credential' }])).toThrow()
  expect(() => projectPreferences(local, [mode, mode])).toThrow()
})
it('retains every shipped mode and action label', () => {
  const snapshot = projectPreferences(settings, BUILTIN_MODES)
  const restored = readPreferences(JSON.parse(JSON.stringify(snapshot)), settings)
  expect(restored.modes.map((m) => [m.id, m.quickActions])).toEqual(BUILTIN_MODES.map((m) => [m.id, m.quickActions]))
})
it.each([
  'g2ar_' + 'abcdefghij'.repeat(4) + 'abA',
  'Bearer test-only',
  'Bearer\ntest-only',
  'g2ac_' + 'abcdefghij'.repeat(4) + 'abA',
])('rejects credential-shaped action prompts %#', (prompt) => {
  expect(() =>
    projectPreferences(settings, [{ ...mode, quickActions: [{ id: 'qa1', label: '回答', prompt }] }]),
  ).toThrow()
})
it('allows generated UUIDs only as identifiers and never as saved credentials', () => {
  const id = crypto.randomUUID()
  const custom = {
    ...mode,
    id,
    builtin: false,
    quickActions: [{ id: crypto.randomUUID(), label: '例', prompt: '例です' }],
  }
  expect(projectPreferences(settings, [custom]).modes[0]?.id).toBe(id)
  expect(() => projectPreferences(settings, [{ ...custom, purpose: id }])).toThrow()
  const local = structuredClone(settings)
  local.llmProviders[0]!.endpoint.apiKey = id
  expect(() => projectPreferences(local, [custom])).toThrow()
  expect(() =>
    projectPreferences(settings, [{ ...custom, quickActions: [...custom.quickActions, ...custom.quickActions] }]),
  ).toThrow()
})
it('refuses the translation entry and preserves ordinary language names', () => {
  expect(() => projectPreferences(settings, [{ ...mode, id: 'translate' }])).toThrow()
  expect(projectPreferences(settings, [{ ...mode, name: 'Basic English' }]).modes[0]?.name).toBe('Basic English')
})

it('Hindsight consent cannot be backed up or injected into a restored mode', () => {
  const revision = crypto.randomUUID()
  const grant = { mode: mode.id, revision, consent: crypto.randomUUID() }
  const connection = { origin: 'https://memory.invalid', bank: 'demo', revision, apiKey: 'hsk_' + 'abcd'.repeat(8) }
  const local = { ...settings, hindsight: connection }
  const portable = projectPreferences(local, [{ ...mode, hindsight: grant }])
  const text = JSON.stringify(portable)
  for (const value of ['hindsight', grant.consent, revision, connection.origin, connection.apiKey])
    expect(text).not.toContain(value)
  expect(readPreferences(JSON.parse(text), local).modes[0]?.hindsight).toBeUndefined()
  expect(() => readPreferences({ ...portable, modes: [{ ...portable.modes[0], hindsight: grant }] }, local)).toThrow()
})
