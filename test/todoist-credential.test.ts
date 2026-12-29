import { expect, it, vi } from 'vitest'
import { backupCredential } from '../src/backup-credential'
import { projectPreferences } from '../src/backup-preferences'
import {
  containsStoredKey,
  loadSettings,
  parseSettings,
  redact,
  saveSettings,
  todoistToken,
  withoutKeys,
} from '../src/config'
import { unsafeTranscript } from '../src/glasses/text'
import { BUILTIN_MODES } from '../src/modes'
import { networkWhitelist, TODOIST_API } from '../src/providers'

const apiKey = 'a'.repeat(40)
function connected() {
  const settings = parseSettings('')
  settings.todoist = { apiKey, generation: crypto.randomUUID() }
  return settings
}
it.each([31, 32, 128, 129])('checks token length %s', (size) => {
  expect(todoistToken.safeParse('a'.repeat(size)).success).toBe(size >= 32 && size <= 128)
})
it.each(['', apiKey + ' ', apiKey + '\n', ' ' + apiKey, 'Ａ' + apiKey, 'AIza' + apiKey, apiKey + '_'])(
  'rejects unrecognized token input %#',
  (value) => {
    expect(todoistToken.safeParse(value).success).toBe(false)
  },
)
it('reserves only the official origin and keeps tokens local', async () => {
  expect(networkWhitelist().filter((v) => v.includes('todoist'))).toEqual([TODOIST_API])
  const settings = connected()
  let raw = ''
  const store = {
    get: async () => raw,
    set: async (_: string, v: string) => {
      raw = v
      return true
    },
  }
  await saveSettings(store, settings)
  const saved = await loadSettings(store)
  expect(saved.todoist).toEqual(settings.todoist)
  expect(withoutKeys(saved).todoist).toBeNull()
  const text = JSON.stringify(projectPreferences(saved, [BUILTIN_MODES[0]!]))
  for (const value of ['todoist', apiKey, saved.todoist!.generation]) expect(text).not.toContain(value)
  expect(containsStoredKey('前' + apiKey + '後', saved)).toBe(true)
  expect(redact('前' + apiKey + '後', saved)).toBe('前***後')
  for (const value of [apiKey, apiKey.split('').join(' ')]) {
    expect(backupCredential(value, saved)).toBe(true)
    expect(unsafeTranscript(value, saved)).toBe(true)
  }
})
it.each([apiKey, apiKey.slice(0, 16), 'extra' + apiKey])(
  'rejects overlapping credentials on load and save %#',
  async (key) => {
    const s = connected()
    s.llmProviders[0]!.endpoint.apiKey = key
    const store = { get: async () => JSON.stringify(s), set: vi.fn() }
    await expect(saveSettings(store, s)).rejects.toThrow('Todoist')
    expect(store.set).not.toHaveBeenCalled()
    await expect(loadSettings(store)).rejects.toThrow()
  },
)

import { applyPortablePreferences } from '../src/backup-appearance'

it('keeps the destination connection intact and refuses injected records', () => {
  const local = connected()
  const other = connected()
  other.todoist!.apiKey = 'b'.repeat(40)
  const preferences = projectPreferences(other, [BUILTIN_MODES[0]!])
  expect(applyPortablePreferences(local, preferences).todoist).toBe(local.todoist)
  expect(() => applyPortablePreferences(local, { ...preferences, todoist: other.todoist })).toThrow()
  expect(() => projectPreferences(local, [{ ...BUILTIN_MODES[0]!, purpose: apiKey.split('').join(' ') }])).toThrow()
})
it('does not import a malformed connection or discard unrelated appearance settings', () => {
  const settings = { ...connected(), appearance: 'dark', todoist: { apiKey, generation: 'bad' } }
  expect(parseSettings(JSON.stringify(settings))).toMatchObject({ appearance: 'dark', todoist: null })
})
