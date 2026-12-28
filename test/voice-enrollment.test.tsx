// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { AppDB, deleteAllData } from '../src/db'
import { removeModel, voiceFile, voiceRevision } from '../src/stt/model'
import * as acquisition from '../src/stt/voice-capture'
import * as probe from '../src/stt/voice-model'
import { purgeVoices, saveVoice, voiceRevoked, voiceUsable } from '../src/voice-profiles'
import { $, click, disabled, harness, input, ion, settle, top } from './helpers/ui'

afterEach(() => vi.restoreAllMocks())
function sample() {
  const vector = new Float32Array(256)
  vector[0] = 1
  return vector
}
async function prepare() {
  const h = await harness()
  await h.db.voiceModel.put({ id: 'state', revision: voiceRevision, generation: 'one' })
  await h.db.voiceFiles.put({ path: voiceFile.path, bytes: new ArrayBuffer(1) })
  return h
}
async function page() {
  const h = await prepare()
  Object.assign(h.env.controller, { reserveVoice: () => ({ release: vi.fn(), record: vi.fn() }) })
  vi.spyOn(probe, 'checkVoice').mockResolvedValue('one')
  const record = vi.spyOn(acquisition, 'captureVoice').mockImplementation(async () => sample())
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-voice]'))
  await vi.waitFor(() => expect(top().textContent).toContain('保存済み'))
  await click($('[data-testid=probe-model]'))
  await vi.waitFor(() => expect(top().textContent).toContain('合成音の処理'))
  await click($('[data-testid=voice-profiles]'))
  await vi.waitFor(() => expect(disabled($('[data-testid=enroll-self]'))).toBe(false))
  return { ...h, record }
}
it('asks every time, rejects a credential and saves only after both confirmations', async () => {
  const h = await page()
  const field = $('[data-testid=voice-name]')
  await input(field, h.store.get().settings.llmProviders[0]!.endpoint.apiKey)
  const button = $('[data-testid=enroll-other]')
  expect(disabled(button)).toBe(true)
  await input(field, '青葉')
  expect(disabled(button)).toBe(false)
  h.overlays.confirmAnswers.push(false, true, false, true, true)
  for (const n of [0, 1, 2]) {
    await click(button)
    await vi.waitFor(() => expect(disabled(button)).toBe(n === 2))
    expect(h.record).toHaveBeenCalledTimes(n)
    expect(await h.db.voices.count()).toBe(n === 2 ? 1 : 0)
  }
  const [row] = await h.db.voices.toArray()
  expect(row).toMatchObject({ self: false, name: '青葉', vector: sample() })
  expect(await h.record.mock.results[0]?.value).toEqual(new Float32Array(256))
  const second = h.store.get().modes.find((m) => m.id !== row?.modeId)!
  await ion($('[data-testid=voice-mode]'), 'ionChange', { value: second.id })
  await vi.waitFor(() => expect(top().textContent).not.toContain('青葉'))
  await ion($('[data-testid=voice-mode]'), 'ionChange', { value: row!.modeId })
  await vi.waitFor(() => expect(top().textContent).toContain('青葉'))
  await click($('[data-testid=delete-voice]'))
  await vi.waitFor(async () => expect(await h.db.voices.count()).toBe(0))
})
it.each(['model', 'tab', 'host'])('discards pending enrollment on %s', async (why) => {
  const h = await page()
  const host = new AbortController()
  Object.assign(h.env.controller, { playbackSignal: host.signal })
  h.record.mockImplementation(
    async (_bytes, _self, signal) =>
      new Promise((resolve) => signal.addEventListener('abort', () => resolve(sample()))),
  )
  await click($('[data-testid=enroll-self]'))
  await vi.waitFor(() => expect(h.record).toHaveBeenCalledTimes(1))
  if (why === 'model') await removeModel(h.db, true)
  if (why === 'tab') h.env.nav.selectTab('home')
  if (why === 'host') host.abort()
  await vi.waitFor(() => expect(h.record.mock.calls[0]?.[2].aborted).toBe(true))
  await settle()
  expect(await h.db.voices.count()).toBe(0)
})
it.each(['delete mode', 'delete model', 'erase', 'stale', 'replace'])('guards transaction against %s', async (why) => {
  const { db, store } = await prepare()
  const [a, b] = store.get().modes
  const write = (mode = a!, id?: string) =>
    saveVoice(
      db,
      { modeId: mode.id, modeName: mode.name, generation: 'one' },
      { name: '自分', self: true, consentAt: 123, vector: sample() },
      store.get().settings,
      () => true,
      id,
    )
  await write()
  await write(b!)
  const row = (await db.voices.where({ modeId: a!.id }).first())!
  await expect(write()).rejects.toThrow()
  if (why === 'delete mode') {
    await store.deleteMode(a!.id)
    expect((await db.voices.toArray()).map((v) => v.modeId)).toEqual([b!.id])
  }
  if (why === 'delete model' || why === 'erase') {
    await removeModel(db, false)
    expect(await db.voices.count()).toBe(2)
    if (why === 'erase') await deleteAllData(db)
    else await removeModel(db, true)
    expect(await db.voices.count()).toBe(0)
  }
  if (why === 'stale') await db.voiceModel.update('state', { generation: 'two' })
  if (why === 'replace') await write(a!, row.id)
  await expect(write(a!, row.id)).rejects.toThrow()
})
it.each(['host', 'mode rename', 'model swap'])('discards a late save confirmation after %s', async (why) => {
  const h = await page()
  const host = new AbortController()
  Object.assign(h.env.controller, { playbackSignal: host.signal })
  let accept!: () => void
  const confirm = vi
    .spyOn(h.overlays, 'confirm')
    .mockResolvedValueOnce(true)
    .mockImplementationOnce(
      async () =>
        new Promise<boolean>((resolve) => {
          accept = () => resolve(true)
        }),
    )
  await click($('[data-testid=enroll-self]'))
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
  const mode = h.store.get().settings.activeModeId
  if (why === 'mode rename') await h.db.modes.update(mode, { name: '改名' })
  if (why === 'model swap') await h.db.voiceModel.update('state', { generation: 'changed' })
  if (why === 'host') host.abort()
  await vi.waitFor(() => expect(confirm.mock.calls[1]?.[0].signal?.aborted).toBe(true))
  accept()
  await vi.waitFor(() => expect(disabled($('[data-testid=enroll-self]'))).toBe(false))
  expect(await h.db.voices.count()).toBe(0)
  expect(await h.record.mock.results[0]?.value).toEqual(new Float32Array(256))
})
it('never shows the invitation to speak when another microphone job owns capture', async () => {
  const h = await page()
  const confirm = vi.spyOn(h.overlays, 'confirm')
  Object.assign(h.env.controller, { reserveVoice: () => null })
  await click($('[data-testid=enroll-self]'))
  await vi.waitFor(() => expect(top().textContent).toContain('会話や翻訳などを終了'))
  expect(confirm).not.toHaveBeenCalled()
  expect(h.record).not.toHaveBeenCalled()
})

it('§146 requires both confirmations for each unnamed guest and keeps a fixed deadline', async () => {
  const h = await page()
  const button = $('[data-testid=enroll-temporary]')
  h.overlays.confirmAnswers.push(false, true, false, true, true)
  for (const n of [0, 1, 2]) {
    await click(button)
    await vi.waitFor(() => expect(disabled(button)).toBe(false))
    expect(h.record).toHaveBeenCalledTimes(n)
    expect(await h.db.voices.count()).toBe(n === 2 ? 1 : 0)
  }
  const [row] = await h.db.voices.toArray()
  expect(row!.expiresAt).toBe(row!.consentAt + 30 * 86400000)
  expect(row!.self).toBe(false)
  expect(top().textContent).toContain('期限')
  expect(top().textContent).not.toContain('録り直す')
  await click($('[data-testid=delete-voice]'))
  await vi.waitFor(async () => expect(await h.db.voices.count()).toBe(0))
})

it('§146 purges only a temporary profile at exactly 30 days, preserving legacy lookalikes', async () => {
  const { db } = await prepare()
  // The manual purge below advances time independently of the app's wall clock.
  window.dispatchEvent(new Event('pagehide'))
  const consentAt = Date.now()
  const expiresAt = consentAt + 30 * 86400000
  const base = { modeId: 'example', name: 'ゲスト1', self: false, consentAt, vector: sample(), revision: voiceRevision }
  await db.voiceClock.put({ id: 'clock', at: consentAt })
  await db.voices.bulkAdd([
    { ...base, id: 'old' },
    { ...base, id: 'temporary', expiresAt },
  ])
  await purgeVoices(db, expiresAt - 1)
  expect(await db.voices.count()).toBe(2)
  await purgeVoices(db, expiresAt)
  expect(await db.voices.toArray()).toEqual([{ ...base, id: 'old' }])
})

it('§146 refuses expired voice use even if purging aborts, and retries cleanup', async () => {
  const { db } = await prepare()
  // The manual purge below advances time independently of the app's wall clock.
  window.dispatchEvent(new Event('pagehide'))
  const consentAt = Date.now()
  const expiresAt = consentAt + 30 * 86400000
  const row = {
    id: 'temp',
    modeId: 'example',
    name: 'ゲスト1',
    self: false,
    consentAt,
    expiresAt,
    vector: sample(),
    revision: voiceRevision,
  }
  await db.voiceClock.put({ id: 'clock', at: consentAt })
  await db.voices.add(row)
  const fail = () => {
    throw new Error('simulated transaction failure')
  }
  db.voices.hook('deleting', fail)
  try {
    await expect(purgeVoices(db, expiresAt)).rejects.toThrow()
    expect(await db.voices.get('temp')).toBeDefined()
    expect(voiceUsable(row, expiresAt)).toBe(false)
    expect(voiceRevoked(db, row.id)).toBe(true)
  } finally {
    db.voices.hook('deleting').unsubscribe(fail)
  }
  // Even if the clock returns to an otherwise valid time the revoked voice must not reappear.
  await purgeVoices(db, consentAt + 1)
  expect(voiceRevoked(db, row.id)).toBe(false)
  expect(await db.voices.get('temp')).toBeUndefined()
})

it.each(['missing', 'invalid', 'rollback', 'expired'])('§146 cleans temporary voices on return (%s)', async (why) => {
  const { db } = await prepare()
  window.dispatchEvent(new Event('pagehide'))
  const now = Date.now()
  const consentAt = now - (why === 'expired' ? 30 * 86400000 : 1000)
  if (why !== 'missing')
    await db.voiceClock.put({
      id: 'clock',
      at: why === 'invalid' ? Number.NaN : why === 'rollback' ? now + 60000 : consentAt,
    })
  const row = {
    modeId: 'example',
    name: '一時話者1',
    self: false,
    consentAt,
    vector: sample(),
    revision: voiceRevision,
  }
  await db.voices.bulkAdd([
    { ...row, id: 'named' },
    { ...row, id: 'temporary', expiresAt: consentAt + 30 * 86400000 },
  ])
  await settle()
  expect(await db.voices.count()).toBe(2)
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(async () => expect(await db.voices.count()).toBe(1))
  expect(await db.voices.get('named')).toBeDefined()
})

it('§146 refuses promotion or renewal by replacement even with a matching ID', async () => {
  const { db, store } = await prepare()
  const mode = store.get().modes[0]!
  const scope = { modeId: mode.id, modeName: mode.name, generation: 'one' }
  const row = { self: false, name: '一時話者1', consentAt: Date.now(), vector: sample() }
  const entry = { ...row, expiresAt: row.consentAt + 30 * 86400000 }
  await saveVoice(db, scope, entry, store.get().settings, () => true)
  const original = (await db.voices.toArray())[0]!
  for (const replacement of [row, entry])
    await expect(saveVoice(db, scope, replacement, store.get().settings, () => true, original.id)).rejects.toThrow()
  expect(await db.voices.toArray()).toEqual([original])
})

it.each([false, true])(
  '§146 keeps both deadlines across a frozen clock and database reopen (delete failure %s)',
  async (fail) => {
    const { db } = await prepare()
    window.dispatchEvent(new Event('pagehide'))
    const now = Date.now()
    const tick = vi.spyOn(performance, 'now').mockReturnValue(10)
    const base = { name: '一時話者1', modeId: 'example', self: false, vector: sample(), revision: voiceRevision }
    await db.voiceClock.put({ id: 'clock', at: now })
    await db.voices.bulkAdd(
      [60000, 90000].map((n) => ({ ...base, id: String(n), consentAt: now + n - 30 * 86400000, expiresAt: now + n })),
    )
    await purgeVoices(db, now)
    tick.mockReturnValue(60010)
    if (fail) {
      const reject = () => {
        throw new Error('test')
      }
      db.voices.hook('deleting', reject)
      try {
        await expect(purgeVoices(db, now)).rejects.toThrow()
      } finally {
        db.voices.hook('deleting').unsubscribe(reject)
      }
      expect(await db.voices.count()).toBe(2)
    } else await purgeVoices(db, now)
    const reopened = new AppDB(db.name)
    try {
      const clock = await reopened.voiceClock.get('clock')
      expect(clock?.invalid).toContain('60000')
      await purgeVoices(reopened, now)
      expect(await reopened.voices.toCollection().primaryKeys()).toEqual(['90000'])
      tick.mockReturnValue(90009)
      await purgeVoices(reopened, now)
      expect(await reopened.voices.count()).toBe(1)
      tick.mockReturnValue(90010)
      await purgeVoices(reopened, now)
      expect(await reopened.voices.count()).toBe(0)
    } finally {
      reopened.close()
      tick.mockRestore()
    }
  },
)

it('§146 gives a later guest a full lifetime after a clock stall before their consent', async () => {
  const { db, store } = await prepare()
  window.dispatchEvent(new Event('pagehide'))
  const mode = store.get().modes[0]!
  const scope = { modeId: mode.id, modeName: mode.name, generation: 'one' }
  const day = 86400000
  const now = Date.now()
  const elapsed = vi.spyOn(performance, 'now').mockReturnValue(0)
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const add = (name: string) =>
    saveVoice(
      db,
      scope,
      { name, self: false, vector: sample(), consentAt: now, expiresAt: now + 30 * day },
      store.get().settings,
      () => true,
    )
  await add('一時話者1')
  elapsed.mockReturnValue(day)
  await add('一時話者2')
  elapsed.mockReturnValue(30 * day)
  await purgeVoices(db, now + 29 * day)
  expect((await db.voices.toArray()).map((p) => p.name)).toEqual(['一時話者2'])
  elapsed.mockReturnValue(31 * day - 1)
  await purgeVoices(db, now + 30 * day - 1)
  expect(await db.voices.count()).toBe(1)
  elapsed.mockReturnValue(31 * day)
  await purgeVoices(db, now + 30 * day)
  expect(await db.voices.count()).toBe(0)
})

it.each(['rollback', 'other mode', 'enrollment', 'before consent', 'during insert', 'after consent'])(
  '§146 checks startup eligibility despite failed deletion (%s)',
  async (scenario) => {
    const { db, store } = await prepare()
    window.dispatchEvent(new Event('pagehide'))
    const mode = store.get().modes[0]!
    const scope = { modeId: mode.id, modeName: mode.name, generation: 'one' }
    const now = Date.now()
    const time = vi.spyOn(Date, 'now').mockReturnValue(now)
    await saveVoice(
      db,
      scope,
      {
        name: '一時話者1',
        self: false,
        vector: sample(),
        consentAt: now - 10000,
        expiresAt: now - 10000 + 30 * 86400000,
      },
      store.get().settings,
      () => true,
    )
    if (scenario === 'other mode') {
      const [row] = await db.voices.toArray()
      await db.voices.add({
        ...row!,
        id: 'expired',
        modeId: store.get().modes[1]!.id,
        consentAt: now - 31 * 86400000,
        expiresAt: now - 86400000,
      })
    }
    const [id] = await db.voices.toCollection().primaryKeys()
    const { LiveVoice } = await import('../src/stt/live-voice')
    const reject = () => {
      throw new Error('simulated deletion failure')
    }
    db.voices.hook('deleting', reject)
    const load = vi.spyOn(db.voiceFiles, 'get')
    const attempt = async () => {
      const failed = vi.fn()
      const session = new LiveVoice(vi.fn(), failed)
      session.start(db, scope, store.get().settings)
      try {
        await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce())
      } finally {
        session.stop()
      }
    }
    try {
      if (scenario === 'other mode') {
        // The synthetic model fails verification, but only after eligibility succeeds.
        await attempt()
        expect(load).toHaveBeenCalledOnce()
        expect((await db.voiceClock.get('clock'))?.invalid).toEqual(['expired'])
        return
      }
      const during = scenario === 'during insert' || scenario === 'after consent'
      const rewind = () => {
        time.mockReturnValue(now - 1000)
      }
      if (during) db.voices.hook('creating', rewind)
      else rewind()
      if (scenario === 'rollback') await attempt()
      else {
        const consentAt = scenario === 'before consent' || scenario === 'during insert' ? now : now - 2000
        await expect(
          saveVoice(
            db,
            scope,
            {
              name: '一時話者2',
              self: false,
              vector: sample(),
              consentAt,
              expiresAt: consentAt + 30 * 86400000,
            },
            store.get().settings,
            () => true,
          ),
        ).rejects.toThrow()
        if (during) db.voices.hook('creating').unsubscribe(rewind)
      }
      time.mockReturnValue(now)
      expect(await db.voices.count()).toBe(1)
      expect((await db.voiceClock.get('clock'))?.invalid).toContain(id)
      await attempt()
      expect(load).not.toHaveBeenCalled()
    } finally {
      db.voices.hook('deleting').unsubscribe(reject)
    }
    await purgeVoices(db)
    expect(await db.voices.count()).toBe(0)
  },
)
