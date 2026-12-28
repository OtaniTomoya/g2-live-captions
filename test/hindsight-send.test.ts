import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB, loadModes } from '../src/db'
import { deliverPreview, previewSpeech } from '../src/hindsight-send'
import { HINDSIGHT_ORIGINS } from '../src/providers'
import { session } from './helpers/lifecycle'

const site = 'https://memory.invalid'
const key = 'hsk_' + 'abcd'.repeat(8)
const connection = { origin: site, apiKey: key, bank: 'demo', revision: crypto.randomUUID() }
const settings = SettingsSchema.parse({ ...DEFAULT_SETTINGS, hindsight: connection })
const request = vi.fn<typeof fetch>()
const db = new AppDB(crypto.randomUUID())
const id = crypto.randomUUID()
const owner = { verify: async () => true, settings, signal: new AbortController().signal, active: () => true }
beforeEach(async () => {
  const hosts = HINDSIGHT_ORIGINS as Set<string>
  const saved = [...hosts]
  hosts.clear()
  hosts.add(site)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', request.mockReset())
  await db.open()
  const [mode] = await loadModes(db)
  await db.sessions.add({ ...session(id), modeId: mode!.id, endedAt: 999 })
  await db.segments.add({ id: 1, sessionId: id, at: 100, speaker: 'other', text: '木曜の予定' })
  return async () => {
    hosts.clear()
    for (const host of saved) hosts.add(host)
    vi.unstubAllGlobals()
    await db.delete()
  }
})
it('reserves one attempt across two previews and reuses the external document on deliberate replacement', async () => {
  request.mockImplementation(async (_, init) =>
    Response.json({
      operation_id: JSON.parse(String(init?.body)).operation_id,
      bank_id: 'demo',
      items_count: 1,
      async: true,
      success: true,
    }),
  )
  const preview = await previewSpeech(db, id, owner)
  const send = () => deliverPreview(db, preview!, owner)
  expect((await Promise.all([send(), send()])).sort()).toEqual(['accepted', 'changed'])
  expect(request).toHaveBeenCalledOnce()
  const next = await previewSpeech(db, id, owner)
  expect(next?.previous?.state).toBe('accepted')
  expect(await deliverPreview(db, next!, owner)).toBe('accepted')
  const bodies = request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
  expect(bodies[1].items[0].document_id).toBe(bodies[0].items[0].document_id)
  expect(bodies[1].operation_id).not.toBe(bodies[0].operation_id)
  expect(JSON.stringify(bodies)).not.toContain(id)
})
it.each(['delete', 'edit', 'private', 'stale', 'revoke'])('drops stale confirmation after %s', async (kind) => {
  const preview = await previewSpeech(db, id, owner)
  const changed = { ...owner }
  if (kind === 'delete') await db.sessions.delete(id)
  if (kind === 'edit') await db.segments.update(1, { editedText: '金曜' })
  if (kind === 'private') changed.settings = { ...settings, privateMode: true }
  if (kind === 'stale') changed.settings = { ...settings, hindsight: { ...connection, revision: crypto.randomUUID() } }
  if (kind === 'revoke') changed.active = () => false
  expect(await deliverPreview(db, preview!, changed)).toBe('changed')
  expect(request).not.toHaveBeenCalled()
})
it('uses a separate document after reconfiguration even for the same bank', async () => {
  request
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
  const initial = await previewSpeech(db, id, owner)
  expect(await deliverPreview(db, initial!, owner)).toBe('access')
  const changed = { ...owner, settings: { ...settings, hindsight: { ...connection, revision: crypto.randomUUID() } } }
  const next = await previewSpeech(db, id, changed)
  expect(await deliverPreview(db, next!, changed)).toBe('busy')
  const bodies = request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
  expect(bodies[1].items[0].document_id).not.toBe(bodies[0].items[0].document_id)
})
it('blocks renewed confirmation while the first request can still be in flight', async () => {
  const local = new AbortController()
  request.mockImplementationOnce(() => new Promise(() => {}))
  const first = await previewSpeech(db, id, owner)
  const pending = deliverPreview(db, first!, { ...owner, signal: local.signal })
  try {
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
    const second = await previewSpeech(db, id, owner)
    expect(await deliverPreview(db, second!, owner)).toBe('pending')
    expect(request).toHaveBeenCalledOnce()
  } finally {
    local.abort()
  }
  expect(await pending).toBe('unknown')
})
it('never dispatches when a slow reservation leaves less than the request timeout', async () => {
  const preview = await previewSpeech(db, id, owner)
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  function delayCommit() {
    clock.mockReturnValue(now + 15000)
  }
  db.sessions.hook('updating', delayCommit)
  try {
    expect(await deliverPreview(db, preview!, owner)).toBe('cancelled')
    expect(request).not.toHaveBeenCalled()
  } finally {
    db.sessions.hook('updating').unsubscribe(delayCommit)
    clock.mockRestore()
  }
})

import { sendOnEnd } from '../src/hindsight-auto'

it.each(['manual', 'both', 'revoke', 'delete', 'incomplete', 'merged'])(
  'Hindsight automatic reservation %s',
  async (kind) => {
    const row = (await db.sessions.get(id))!
    const grant = { mode: row.modeId, revision: connection.revision, consent: crypto.randomUUID() }
    await db.modes.update(row.modeId, { hindsight: grant })
    const auto = () => sendOnEnd(db, id, grant, settings, owner.signal, owner.active, async () => true)
    if (kind === 'incomplete' || kind === 'merged') {
      await db.sessions.update(id, kind === 'merged' ? { mergeId: crypto.randomUUID() } : { saveIncomplete: true })
      await auto()
      expect(request).not.toHaveBeenCalled()
      return
    }
    if (kind === 'manual' || kind === 'both') {
      const preview = (await previewSpeech(db, id, owner))!
      request.mockResolvedValue(new Response(null, { status: 429 }))
      if (kind === 'manual') await deliverPreview(db, preview, owner)
      else await Promise.all([auto(), deliverPreview(db, preview, owner), auto()])
      await auto()
      expect(request).toHaveBeenCalledOnce()
      expect((await db.sessions.get(id))?.hindsight?.state).toBe('busy')
      return
    }
    request.mockImplementationOnce(() => new Promise(() => {}))
    const running = auto()
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
    if (kind === 'delete') await db.sessions.delete(id)
    else await db.modes.update(row.modeId, { hindsight: undefined })
    await running
    expect(request.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    if (kind === 'delete') expect(await db.sessions.get(id)).toBeUndefined()
    else expect((await db.sessions.get(id))?.hindsight?.state).toBe('unknown')
  },
)

it.each(['manual', 'automatic', 'reservation', 'permission'])(
  'Hindsight rechecks %s after persisted settings verification',
  async (kind) => {
    const row = (await db.sessions.get(id))!
    const grant = { mode: row.modeId, revision: connection.revision, consent: crypto.randomUUID() }
    await db.modes.update(row.modeId, { hindsight: grant })
    const preview = await previewSpeech(db, id, owner)
    const next = crypto.randomUUID()
    const verify = async () => {
      const previous = (await db.sessions.get(id))!.hindsight!
      expect(previous.state).toBe('unknown')
      if (kind === 'reservation') await db.sessions.update(id, { hindsight: { ...previous, id: next } })
      else if (kind === 'permission') await db.modes.update(row.modeId, { hindsight: undefined })
      else await db.segments.update(1, { editedText: '訂正済み' })
      return true
    }
    const result = await deliverPreview(db, preview!, {
      ...owner,
      verify,
      ...(kind === 'manual' ? {} : { automatic: grant.consent }),
    })
    expect(request).not.toHaveBeenCalled()
    expect(result).toBe('cancelled')
    const last = (await db.sessions.get(id))!.hindsight!
    if (kind === 'reservation') expect(last).toMatchObject({ id: next, state: 'unknown' })
    else expect(last.state).toBe('cancelled')
  },
)
