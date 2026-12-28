// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { createSnapshot } from '../src/backup-snapshot'
import { AppDB, loadModes } from '../src/db'
import { session } from './helpers/lifecycle'
import { harness } from './helpers/ui'

async function fixture() {
  const { env, db, controller } = await harness()
  const source = new AppDB(crypto.randomUUID())
  try {
    await source.open()
    const [mode] = await loadModes(source)
    await source.modes.update(mode!.id, { name: '復旧したモード' })
    const id = crypto.randomUUID()
    await source.sessions.add({ ...session(id), endedAt: 100 })
    const settings = env.store.get().settings
    const { bytes } = await createSnapshot(source, settings, () => true, new AbortController().signal)
    const run = () =>
      env.store.restoreBackup(
        bytes,
        settings,
        () => true,
        new AbortController().signal,
        () => settings,
        undefined,
      )
    return { env, controller, db, id, run }
  } finally {
    await source.delete()
  }
}
it('refreshes modes and sessions immediately after committing', async () => {
  const { env, db, run, id } = await fixture()
  await expect(run()).resolves.toBe(true)
  expect(env.store.get().modes.some((mode) => mode.name === '復旧したモード')).toBe(true)
  expect(env.store.get().sessions?.map((row) => row.id)).toContain(id)
  expect(await db.sessions.count()).toBe(1)
})
it('serializes with settings and refuses obsolete approvals', async () => {
  const { env, db, run } = await fixture()
  const change = env.store.update((s) => ({ ...s, appearance: 'dark' }))
  const attempt = run()
  await change
  await expect(attempt).rejects.toMatchObject({ reason: 'cancelled' })
  expect(await db.sessions.count()).toBe(0)
})
it('distinguishes refresh failure after a successful commit', async () => {
  const { db, run } = await fixture()
  const spy = vi.spyOn(db.modes, 'orderBy').mockImplementationOnce(() => {
    throw Error('unavailable')
  })
  try {
    await expect(run()).resolves.toBe(false)
    expect(await db.sessions.count()).toBe(1)
  } finally {
    spy.mockRestore()
  }
})

import { applyPortablePreferences } from '../src/backup-appearance'
import { projectPreferences } from '../src/backup-preferences'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'

it('applies only the selected display fields and refuses injected grants', () => {
  const local = SettingsSchema.parse({ ...DEFAULT_SETTINGS, appearance: 'light', commands: ['端末の設定'] })
  const portable = projectPreferences({ ...local, appearance: 'dark', commands: [] }, [])
  expect(applyPortablePreferences(local, portable)).toEqual({ ...local, appearance: 'dark' })
  expect(() => applyPortablePreferences(local, { ...portable, llmProviders: [] })).toThrow()
  expect(() => applyPortablePreferences(local, { ...portable, hub: { ...portable.hub, weather: true } })).toThrow()
  expect(() => applyPortablePreferences({ ...local, privateMode: true }, portable)).toThrow()
})
