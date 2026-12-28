// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DRIVE_SCOPE } from '../src/calendar-connection'
import { newResetId } from '../src/config'
import { DRIVE_WORKERS } from '../src/providers'
import { templates } from '../src/recap'
import { SessionDetailPage } from '../src/ui/sessions'
import { session } from './helpers/lifecycle'
import { byText, click, configured, harness, settle, top } from './helpers/ui'

const origin = 'https://drive.invalid'
const workers = DRIVE_WORKERS as Set<string>
const envelope = 'A'.repeat(16) + '.' + 'b'.repeat(32)
const drive = { origin, envelope, generation: newResetId() }
const request = vi.fn<typeof fetch>()
beforeEach(() => {
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', request.mockReset())
})
afterEach(() => {
  workers.delete(origin)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
it.each([
  'renew-private',
  'renew-reconnect',
  'cover',
  'disconnect',
  'delete',
  'background',
  'lost',
  'denied',
  'changed',
  'leave',
  'private',
  'cancel',
  'pending',
  'other-attempt',
  'recover',
])('reviews the exact outline and handles %s', async (kind) => {
  const { env, db, overlays } = await harness({ ...configured(), drive })
  const id = crypto.randomUUID()
  const marker = crypto.randomUUID()
  const previous = {
    id: crypto.randomUUID(),
    marker,
    generation: drive.generation,
    started: kind === 'pending' ? Date.now() : 0,
    state: 'unknown' as const,
  }
  await db.sessions.add({
    ...session(id),
    endedAt: 123,
    ...(kind === 'pending' || kind === 'recover' ? { driveDocument: previous } : {}),
  })
  await db.segments.add({ id: 1, sessionId: id, at: 1, text: '非公開の原文', speaker: 'unknown' })
  await db.recaps.add({
    sessionId: id,
    generation: crypto.randomUUID(),
    revision: 0,
    at: 100,
    template: templates[0]!,
    style: '標準',
    count: 1,
    points: [{ kind: 'action', text: '確認する事項', sources: [{ id: 1, start: 0, quote: '非公開' }] }],
  })
  env.nav.push(<SessionDetailPage id={id} exportOnly />)
  await vi.waitFor(() => expect(top().textContent).toContain('Google ドライブへの保存内容を確認'))
  await click(byText('Google ドライブへの保存内容を確認', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('☐ 確認する事項'))
  expect(request).not.toHaveBeenCalled()
  if (kind === 'pending') {
    expect(top().textContent).toContain('1分以上待ち')
    expect(top().textContent).not.toContain('ドライブへの保存を確認')
    return
  }
  const confirm = vi.spyOn(overlays, 'confirm').mockImplementationOnce(async () => {
    if (kind === 'other-attempt') await db.sessions.update(id, { driveDocument: { ...previous, started: Date.now() } })
    if (kind === 'changed') await db.recaps.update(id, { generation: crypto.randomUUID() })
    if (kind === 'leave') window.dispatchEvent(new Event('pagehide'))
    if (kind === 'private') await env.store.update((s) => ({ ...s, privateMode: true }))
    return kind !== 'cancel'
  })
  if (kind.startsWith('renew-')) request.mockImplementationOnce(() => new Promise(() => {}))
  else
    request.mockResolvedValueOnce(
      Response.json({ access: 'access-fixture', scope: DRIVE_SCOPE, envelope, expiresIn: 60 }),
    )
  const interrupt = ['cover', 'disconnect', 'delete', 'background'].includes(kind)
  if (interrupt) request.mockImplementationOnce(() => new Promise(() => {}))
  else if (kind === 'denied') request.mockResolvedValueOnce(new Response(null, { status: 403 }))
  else if (kind === 'recover') request.mockResolvedValueOnce(Response.json({ files: [] }))
  else request.mockRejectedValueOnce(new Error('lost'))
  await click(byText('ドライブへの保存を確認', 'ion-button'))
  await vi.waitFor(() => expect(confirm).toHaveBeenCalled())
  expect(confirm.mock.calls[0]![0].message).toContain('同時に共有')
  if (['leave', 'private', 'cancel'].includes(kind)) {
    expect(request).not.toHaveBeenCalled()
    return
  }
  if (kind.startsWith('renew-')) {
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
    expect(request.mock.calls[0]?.[0]).toBe(origin + '/refresh')
    if (kind === 'renew-private') await env.store.update((s) => ({ ...s, privateMode: true }))
    else await env.store.update((s) => ({ ...s, drive: { ...drive, generation: newResetId() } }))
    await vi.waitFor(() => expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true))
    await settle()
    expect(request).toHaveBeenCalledOnce()
    expect((await db.sessions.get(id))?.driveDocument).toBeUndefined()
    return
  }
  if (interrupt) {
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(top().textContent).toContain('保存中です'))
    await settle()
    expect(top().textContent).not.toContain('届いたか分かりません')
    if (kind === 'cover') top().dispatchEvent(new Event('ionViewWillLeave'))
    if (kind === 'disconnect') await env.store.update((s) => ({ ...s, drive: null }))
    if (kind === 'delete') await db.sessions.delete(id)
    if (kind === 'background') window.dispatchEvent(new Event('pagehide'))
    await vi.waitFor(() => expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true))
    expect(request).toHaveBeenCalledTimes(2)
    if (kind === 'delete') expect(await db.sessions.get(id)).toBeUndefined()
    else expect((await db.sessions.get(id))?.driveDocument?.state).toBe('unknown')
    return
  }
  const expected = {
    'other-attempt': '1分以上待ち',
    changed: '設定や会話が変わりました',
    lost: '届いたか分かりません',
    denied: '書き込み権限',
    recover: '文書を確認できません',
  }[kind]!
  await vi.waitFor(() => expect(top().textContent).toContain(expected))
  const row = (await db.sessions.get(id))?.driveDocument
  if (kind === 'other-attempt') {
    expect(request).not.toHaveBeenCalled()
    expect(row?.id).toBe(previous.id)
    return
  }
  if (kind === 'changed') {
    expect(request).toHaveBeenCalledTimes(1)
    return
  }
  expect(request).toHaveBeenCalledTimes(2)
  expect(row?.notCreated).toBe(kind === 'denied' ? true : undefined)
  if (kind === 'recover') {
    expect(request.mock.calls[1]![1]?.method).toBe('GET')
    expect(row?.marker).toBe(marker)
  }
})

import { previewDrive, saveDrive } from '../src/drive-send'
import { doc, id as file, metadataFor, result } from './helpers/drive'

it('reserves a single document even with concurrent confirmation, then updates its acknowledged revision', async () => {
  const { env, db } = await harness({ ...configured(), drive })
  const id = crypto.randomUUID()
  await db.sessions.add({ ...session(id), endedAt: 123 })
  await db.segments.add({ id: 1, sessionId: id, at: 1, text: '非公開の原文', speaker: 'unknown' })
  await db.recaps.add({
    sessionId: id,
    generation: crypto.randomUUID(),
    revision: 0,
    at: 100,
    template: templates[0]!,
    style: '標準',
    count: 1,
    points: [{ kind: 'action', text: '確認する事項', sources: [{ id: 1, start: 0, quote: '非公開' }] }],
  })
  const owner = { active: () => true, signal: new AbortController().signal, settings: env.store.get().settings }
  const first = await previewDrive(db, id, owner)
  let marker = ''
  let writes = 0
  const creates = vi.fn()
  request.mockImplementation(async (url, init) => {
    const path = String(url)
    if (path.startsWith(origin))
      return Response.json({ access: 'access-fixture', scope: DRIVE_SCOPE, envelope, expiresIn: 300 })
    if (path.includes('files?fields=id')) {
      creates()
      marker = JSON.parse(String(init?.body)).appProperties.g2Document
      return Response.json({ id: file })
    }
    if (path.includes('/files/')) return Response.json({ ...metadataFor(marker), version: String(writes + 1) })
    if (path.endsWith(':batchUpdate')) {
      writes++
      return Response.json(result)
    }
    return Response.json({ ...doc, revisionId: writes ? 'b' : 'a' })
  })
  const save = () => saveDrive(env.store, first!, owner)
  expect((await Promise.all([save(), save()])).sort()).toEqual(['accepted', 'changed'])
  const next = await previewDrive(db, id, owner)
  expect(next?.previous?.receipt?.revision).toBe('b')
  expect(await saveDrive(env.store, next!, owner)).toBe('accepted')
  expect(creates).toHaveBeenCalledOnce()
  expect(writes).toBe(2)
  expect(JSON.stringify(request.mock.calls)).not.toContain('非公開の原文')
})

it('recovers the original blank file after a lost creation response and keeps receipt ownership across failed reconnects', async () => {
  const { env, db } = await harness({ ...configured(), drive })
  const id = crypto.randomUUID()
  await db.sessions.add({ ...session(id), endedAt: 123 })
  await db.segments.add({ id: 1, sessionId: id, at: 1, text: '非公開の原文', speaker: 'unknown' })
  await db.recaps.add({
    sessionId: id,
    generation: crypto.randomUUID(),
    revision: 0,
    at: 100,
    template: templates[0]!,
    style: '標準',
    count: 1,
    points: [{ kind: 'action', text: '確認する事項', sources: [{ id: 1, start: 0, quote: '非公開' }] }],
  })
  const owner = { active: () => true, signal: new AbortController().signal, settings: env.store.get().settings }
  const first = await previewDrive(db, id, owner)

  const reply = (data: unknown) => request.mockResolvedValueOnce(Response.json(data))
  const authorize = () => reply({ access: 'access-fixture', scope: DRIVE_SCOPE, envelope, expiresIn: 300 })
  authorize()
  request.mockRejectedValueOnce(new Error('lost'))
  expect(await saveDrive(env.store, first!, owner)).toBe('unknown')
  const lost = await previewDrive(db, id, owner)
  expect(lost?.previous?.marker).toBe(JSON.parse(String(request.mock.calls[1]![1]?.body)).appProperties.g2Document)
  expect(await saveDrive(env.store, lost!, owner)).toBe('pending')
  expect(request).toHaveBeenCalledTimes(2)
  await db.sessions.update(id, { 'driveDocument.started': Date.now() - 61000 })
  const recovery = await previewDrive(db, id, owner)
  const meta = metadataFor(recovery!.previous!.marker)
  const after = { ...doc, revisionId: 'b' }
  for (const response of [{ files: [{ id: file }] }, doc, meta, doc, meta, result, after, meta, after]) reply(response)
  expect(await saveDrive(env.store, recovery!, owner)).toBe('accepted')
  expect(request.mock.calls.filter(([url]) => String(url).includes('/files?fields=id'))).toHaveLength(1)
  expect(decodeURIComponent(String(request.mock.calls[2]![0]))).toContain(lost!.previous!.marker)
  await env.store.update((s) => ({ ...s, drive: { ...drive, generation: newResetId() } }))
  const changed = { ...owner, settings: env.store.get().settings }
  authorize()
  request.mockResolvedValueOnce(new Response(null, { status: 403 }))
  const update = await previewDrive(db, id, changed)
  expect(await saveDrive(env.store, update!, changed)).toBe('access')
  expect((await previewDrive(db, id, changed))?.previous?.generation).toBe(drive.generation)
})
