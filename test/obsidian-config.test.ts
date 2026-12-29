// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it } from 'vitest'
import { projectPreferences } from '../src/backup-preferences'
import { containsStoredKey, credentialFor, loadSettings, redact, saveSettings, withoutKeys } from '../src/config'
import { configured, memStore } from './helpers/ui'

const origin = 'https://notes.example.org'
const password = 'g2obs_' + 'x'.repeat(43)
const obsidian = { origin, apiKey: password, revision: crypto.randomUUID() }
it('keeps connection and credentials out of exports and other providers', async () => {
  const settings = configured({ obsidian })
  const kv = memStore()
  await saveSettings(kv, settings)
  expect((await loadSettings(kv)).obsidian).toEqual(obsidian)
  for (const item of [password]) {
    expect(credentialFor({ ...settings.llmProviders[0]!.endpoint, apiKey: item })).toBeNull()
    expect(containsStoredKey(item, settings)).toBe(true)
    expect(redact(item, settings)).toBe('***')
  }
  const serialized = JSON.stringify([withoutKeys(settings), projectPreferences(settings, [])])
  for (const value of [password, origin, obsidian.revision]) expect(serialized).not.toContain(value)
  expect(credentialFor({ ...settings.llmProviders[0]!.endpoint, apiKey: password })).toBeNull()
  const other = { ...settings, search: { ...settings.search, tavily: { ...settings.search.tavily, apiKey: password } } }
  await expect(saveSettings(kv, other)).rejects.toThrow()
})
