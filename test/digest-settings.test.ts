// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { dailyTarget } from '../src/chesly-run'
import {
  canonicalBaseUrl,
  containsIntegrationKey,
  containsStoredKey,
  credentialFor,
  loadSettings,
  parseSettings,
  redact,
  SETTINGS_STORAGE_KEY,
  saveSettings,
  withoutKeys,
} from '../src/config'
import { readDigest, setDigest } from '../src/digest-ledger'
import { configured, harness, memStore } from './helpers/ui'

const connection = {
  origin: 'https://digest.invalid',
  apiKey: 'g2dg_' + 'A'.repeat(43),
  pin: btoa('b'.repeat(32)),
  zone: 'Asia/Tokyo',
}
const digest = { revision: crypto.randomUUID(), connection }
const chesly = {
  revision: crypto.randomUUID(),
  apiKey: 'ck_live_' + 'z'.repeat(32),
  owner: { user: 'usr_demo', key: 'key_demo', scope: 'read' as const },
}
afterEach(() => {
  vi.restoreAllMocks()
})
async function setup() {
  const h = await harness(configured({ digest, chesly }))
  const settings = h.store.get().settings
  const grant = {
    revision: chesly.revision,
    service: digest.revision,
    zone: connection.zone,
    target: (await dailyTarget(settings))!,
    accounts: [{ id: 'acct_demo', network: 'email' }],
  }
  await setDigest(h.db, undefined, grant, () => true)
  return h
}
it('keeps the dedicated record local and masks both credentials', async () => {
  const kv = memStore()
  expect(parseSettings('{}').digest).toBeNull()
  await saveSettings(kv, configured({ digest }))
  const s = await loadSettings(kv)
  expect(s.digest).toEqual(digest)
  for (const value of [connection.apiKey, connection.pin]) {
    expect(containsIntegrationKey(value, s)).toBe(true)
    expect(containsStoredKey(value, s)).toBe(true)
    expect(redact(value, s)).not.toContain(value)
    expect(JSON.stringify(withoutKeys(s))).not.toContain(value)
  }
})
it('refuses malformed and overlapping credentials without writing', async () => {
  const kv = memStore()
  for (const patch of [
    { zone: 'Bad/Zone' },
    { pin: 'bad' },
    { apiKey: 'bad' },
    { origin: 'http://digest.invalid' },
    { address: 'extra' },
  ]) {
    const s = configured({ digest: { ...digest, connection: { ...connection, ...patch } } })
    expect(parseSettings(JSON.stringify(s)).digest).toBeNull()
    await expect(saveSettings(kv, s)).rejects.toThrow()
  }
  const s = configured({ digest })
  s.llmProviders[0]!.endpoint.apiKey = connection.pin
  await expect(saveSettings(kv, s)).rejects.toThrow()
  expect(kv.data).toEqual({})
})
it.each(['private', 'unlink', 'service', 'inbox', 'ai'])('revokes on %s', async (kind) => {
  const { store, db } = await setup()
  await store.update((s) =>
    kind === 'private'
      ? { ...s, privateMode: true }
      : kind === 'unlink'
        ? { ...s, digest: null }
        : kind === 'service'
          ? { ...s, digest: { ...digest, revision: crypto.randomUUID() } }
          : kind === 'inbox'
            ? { ...s, chesly: null }
            : { ...s, llmProviders: s.llmProviders.map((p) => ({ ...p, model: 'other' })) },
  )
  expect((await readDigest(db))?.grant).toBeNull()
})
it('keeps consent on unrelated settings, disallows revision reuse', async () => {
  const { store, db } = await setup()
  await store.update((s) => ({ ...s, debugLog: !s.debugLog }))
  await expect(
    store.update((s) => ({ ...s, digest: { ...digest, connection: { ...connection, zone: 'UTC' } } })),
  ).rejects.toThrow()
  expect((await readDigest(db))?.grant?.service).toBe(digest.revision)
})
it('revokes before a failed native write', async () => {
  const { store, db, kv } = await setup()
  vi.spyOn(kv, 'set').mockResolvedValue(false)
  await expect(store.update((s) => ({ ...s, digest: null }))).rejects.toThrow()
  expect((await readDigest(db))?.grant).toBeNull()
  expect((await loadSettings(kv)).digest).toEqual(digest)
})
it('refuses stale views without removing newer settings', async () => {
  const { store, kv } = await setup()
  kv.data[SETTINGS_STORAGE_KEY] = JSON.stringify({ ...store.get().settings, digest: null })
  await expect(store.update((s) => ({ ...s, debugLog: true }))).rejects.toThrow()
  expect((await loadSettings(kv)).digest).toBeNull()
})
it('allows offline removal even with malformed ledger', async () => {
  const { store, db } = await setup()
  await db.cheslyDigest.put({ id: 'current', generation: 'bad', grant: null, last: null })
  await store.updateVaultConnection(
    store.get().settings,
    () => true,
    (s) => ({ ...s, digest: null }),
  )
  expect(store.get().settings.digest).toBeNull()
  expect((await readDigest(db))?.last?.outcome).toBe('reset')
})
it('rejects raw and escaped digest pins in endpoint paths before save and dispatch', async () => {
  const s = configured({ digest })
  const p = s.llmProviders[0]!
  for (const pin of [connection.pin, encodeURIComponent(connection.pin)]) {
    const baseUrl = p.endpoint.baseUrl + '/' + pin
    const endpoint = { ...p.endpoint, baseUrl }
    expect(canonicalBaseUrl(baseUrl)).toBeNull()
    expect(credentialFor(endpoint)).toBeNull()
    await expect(saveSettings(memStore(), { ...s, llmProviders: [{ ...p, endpoint }] })).rejects.toThrow()
  }
})
it.each(['private', 'ai', 'connection'])('expires even an off prompt across %s changes', async (kind) => {
  const { db, store } = await setup()
  const row = (await readDigest(db))!
  const off = await setDigest(db, row.generation, null, () => true)
  await store.update((s) =>
    kind === 'private'
      ? { ...s, privateMode: true }
      : kind === 'connection'
        ? { ...s, digest: null }
        : { ...s, llmProviders: s.llmProviders.map((p) => ({ ...p, model: 'other' })) },
  )
  await expect(setDigest(db, off.generation, row.grant, () => true)).rejects.toThrow()
})
