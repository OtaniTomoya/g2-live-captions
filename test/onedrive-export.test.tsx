// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ONEDRIVE_SCOPE } from '../src/calendar-connection'
import { newResetId } from '../src/config'
import { ONEDRIVE_WORKERS } from '../src/providers'
import { templates } from '../src/recap'
import { SessionDetailPage } from '../src/ui/sessions'
import { session } from './helpers/lifecycle'
import { byText, click, configured, harness, settle, top } from './helpers/ui'

const origin = 'https://onedrive.invalid'
const workers = ONEDRIVE_WORKERS as Set<string>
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
  'unrelated',
  'edited',
  'rate',
  'network',
  'invalid',
  'pending',
  'saved',
  'lost',
  'changed',
  'other',
  'private',
  'leave',
  'cancel',
  'denied',
  'cover',
])('checks before saving a Word document and handles %s', async (kind) => {
  const { env, db, overlays } = await harness({ ...configured(), onedrive: drive })
  const id = crypto.randomUUID()
  const marker = crypto.randomUUID()
  const previous = {
    id: crypto.randomUUID(),
    marker,
    generation: drive.generation,
    state: 'unknown' as const,
  }
  await db.sessions.add({
    ...session(id),
    endedAt: 123,
    ...(kind === 'invalid'
      ? { oneDriveDocument: { ...previous, marker: 'invalid' } }
      : kind === 'pending'
        ? { oneDriveDocument: previous }
        : {}),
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
  if (kind === 'invalid') {
    await vi.waitFor(() => expect(top().textContent).toContain('保存記録を確認できません'))
    expect(request).not.toHaveBeenCalled()
    return
  }
  if (kind === 'pending') {
    await vi.waitFor(() => expect(top().textContent).toContain(marker))
    expect(top().textContent).not.toContain('OneDriveへの保存内容を確認')
    expect(request).not.toHaveBeenCalled()
    return
  }
  await vi.waitFor(() => expect(top().textContent).toContain('OneDriveへの保存内容を確認'))
  await click(byText('OneDriveへの保存内容を確認', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('☐ 確認する事項'))
  expect(request).not.toHaveBeenCalled()
  const confirm = vi.spyOn(overlays, 'confirm').mockImplementationOnce(async () => {
    if (kind === 'other') await db.sessions.update(id, { oneDriveDocument: previous })
    if (kind === 'changed') await db.recaps.update(id, { generation: crypto.randomUUID() })
    if (kind === 'private') await env.store.update((s) => ({ ...s, privateMode: true }))
    if (kind === 'leave') window.dispatchEvent(new Event('pagehide'))
    return kind !== 'cancel'
  })
  const parent = { id: 'folder', specialFolder: { name: 'approot' }, folder: {} }
  let file: unknown
  if (kind === 'rate') request.mockResolvedValueOnce(new Response(null, { status: 429 }))
  if (kind === 'network') request.mockRejectedValueOnce(new Error('offline'))
  request
    .mockResolvedValueOnce(Response.json({ access: 'access-fixture', scope: ONEDRIVE_SCOPE, envelope, expiresIn: 60 }))
    .mockResolvedValueOnce(Response.json(parent))
    .mockImplementationOnce(async (url, init) => {
      if (kind === 'unrelated') {
        await db.sessions.add({ ...session(crypto.randomUUID()), endedAt: 120 })
        await db.sessions.update(id, { modeName: '別の名前' })
      }
      if (kind === 'edited') {
        await db.recaps.update(id, { generation: crypto.randomUUID() })
        return new Promise(() => {})
      }
      if (kind === 'lost') throw Error('lost')
      if (kind === 'denied') return new Response(null, { status: 403 })
      if (kind === 'cover') return new Promise(() => {})
      file = {
        id: 'file',
        name: String(url).split(':/')[2]!.split(':')[0],
        size: (init!.body as Blob).size,
        file: {},
        eTag: 'first',
        parentReference: { id: parent.id },
      }
      return Response.json(file, { status: 201 })
    })
    .mockResolvedValueOnce(Response.json(parent))
    .mockImplementationOnce(async () => Response.json(file))
  await click(byText('OneDriveへの保存を確認', 'ion-button'))
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce())
  expect(confirm.mock.calls[0]![0].message).toContain('共有')
  if (kind === 'rate' || kind === 'network') {
    await vi.waitFor(() => expect(top().textContent).toContain(kind === 'rate' ? '利用上限' : '通信環境'))
    expect(request).toHaveBeenCalledOnce()
    return
  }
  if (['changed', 'other', 'private', 'leave', 'cancel'].includes(kind)) {
    if (kind === 'changed' || kind === 'other')
      await vi.waitFor(() => expect(top().textContent).toContain('設定や会話が変わりました'))
    await settle()
    expect(request).not.toHaveBeenCalled()
    return
  }
  await vi.waitFor(() => expect(request.mock.calls.length).toBeGreaterThanOrEqual(3))
  const row = (await db.sessions.get(id))!.oneDriveDocument!
  expect(request.mock.calls[2]![0]).toContain('G2-' + row.marker + '.docx')
  if (kind === 'cover') {
    top().dispatchEvent(new Event('ionViewWillLeave'))
    await vi.waitFor(() => expect(request.mock.calls[2]![1]!.signal!.aborted).toBe(true))
  } else {
    await vi.waitFor(() =>
      expect(top().textContent).toContain(
        kind === 'saved' || kind === 'unrelated'
          ? '保存しました。'
          : kind === 'lost' || kind === 'edited'
            ? '保存結果を確認できません'
            : 'OneDriveの許可を確認',
      ),
    )
    await click(byText('閉じる', 'ion-button'))
  }
  await vi.waitFor(() =>
    expect((top().textContent ?? '').includes('OneDriveへの保存内容を確認')).toBe(kind === 'denied'),
  )
  expect((await db.sessions.get(id))?.oneDriveDocument?.state).toBe(
    kind === 'saved' || kind === 'unrelated' ? 'saved' : kind === 'denied' ? 'access' : 'unknown',
  )
  expect(request.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1)
})

it.each(['unknown', 'saved', 'access', 'unsafe'] as const)(
  'explains %s before deletion even after disconnect',
  async (state) => {
    const { env, db, overlays } = await harness(configured())
    const id = crypto.randomUUID()
    const marker = crypto.randomUUID()
    await db.sessions.add({
      ...session(id),
      endedAt: 123,
      oneDriveDocument: { id: crypto.randomUUID(), marker, generation: drive.generation, state },
    })
    env.nav.push(<SessionDetailPage id={id} />)
    await vi.waitFor(() => expect(top().textContent).toContain('この会話を削除'))
    overlays.confirmAnswers.push(false)
    await click(byText('この会話を削除', 'ion-item'))
    const message = overlays.confirmMessages.at(-1)
    if (state === 'access' || state === 'unsafe') {
      expect(message).not.toContain('OneDrive')
      expect(message).not.toContain(marker)
      return
    }
    expect(message).toContain(
      state === 'saved' ? 'OneDriveの文書は残ります' : 'OneDriveに文書が残っている可能性があります',
    )
    expect(overlays.confirmMessages.at(-1)).toContain('G2-' + marker + '.docx')
  },
)
