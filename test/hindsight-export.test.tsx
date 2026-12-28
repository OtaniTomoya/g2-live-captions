// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { SETTINGS_STORAGE_KEY } from '../src/config'
import { HINDSIGHT_ORIGINS } from '../src/providers'
import { $, byText, click, harness, input, settle, top } from './helpers/ui'

const site = 'https://memory.invalid'
const key = 'hsk_' + 'abcd'.repeat(8)
const request = vi.fn()
beforeEach(() => {
  const hosts = HINDSIGHT_ORIGINS as Set<string>
  const saved = [...hosts]
  hosts.clear()
  hosts.add(site)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', request.mockReset())
  return () => {
    hosts.clear()
    for (const host of saved) hosts.add(host)
    vi.unstubAllGlobals()
  }
})

import { SessionDetailPage } from '../src/ui/sessions'
import { session } from './helpers/lifecycle'

it.each([
  'success',
  'leave',
  'cancel',
  'changed',
  'cover',
  'delete',
  'interrupt',
  'disconnect',
  'remove',
  'forgotten',
  'private',
  'replaced',
  'readError',
])('checks the complete preview and permission for %s', async (kind) => {
  const { env, db, overlays, kv } = await harness()
  const id = crypto.randomUUID()
  if (kind === 'success') {
    env.nav.selectTab('settings')
    await settle()
    await click(byText('Hindsightの接続設定', 'ion-button'))
    await input($('ion-input[label="バンク名"]'), 'demo')
    await input($('ion-input[label="Hindsight専用APIキー"]'), key)
    await click(byText('接続設定を保存', 'ion-button'))
    await vi.waitFor(() => expect(env.store.get().settings.hindsight?.bank).toBe('demo'))
    env.nav.selectTab('sessions')
    await settle()
  } else
    await env.store.update((s) => ({
      ...s,
      hindsight: { origin: site, apiKey: key, bank: 'demo', revision: crypto.randomUUID() },
    }))
  await db.sessions.add({ ...session(id), modeId: env.store.get().modes[0]!.id, endedAt: 123 })
  await db.segments.add({ id: 1, sessionId: id, at: 100, text: '送る発言', speaker: 'other' })
  await db.segments.add({ id: 2, sessionId: id, at: 101, text: '別の音声', speaker: 'other', source: 'tab' })
  env.nav.push(<SessionDetailPage id={id} exportOnly />)
  await vi.waitFor(() => expect(top().textContent).toContain('Hindsightへの送信内容を確認'))
  await click(byText('Hindsightへの送信内容を確認', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('送信の確認へ'))
  expect(top().textContent).toContain('送る発言')
  expect(top().textContent).not.toContain('別の音声')
  expect(request).not.toHaveBeenCalled()
  let resume!: (ok: boolean) => void
  const pending = new Promise<boolean>((resolve) => {
    resume = resolve
  })
  vi.spyOn(overlays, 'confirm').mockReturnValueOnce(pending)
  request.mockImplementation(async (_, init) =>
    Response.json({
      operation_id: JSON.parse(init.body).operation_id,
      bank_id: 'demo',
      items_count: 1,
      async: true,
      success: true,
    }),
  )
  const interrupt = ['interrupt', 'disconnect', 'remove'].includes(kind)
  if (interrupt) request.mockImplementationOnce(() => new Promise(() => {}))
  await click(byText('送信の確認へ', 'ion-button'))
  if (kind === 'leave') window.dispatchEvent(new Event('pagehide'))
  if (kind === 'cover') top().dispatchEvent(new Event('ionViewWillLeave'))
  if (kind === 'changed') await db.segments.update(1, { editedText: '別の内容' })
  if (kind === 'delete') await db.sessions.delete(id)
  const current = env.store.get().settings
  if (kind === 'readError') vi.spyOn(kv, 'get').mockRejectedValueOnce(new Error())
  if (kind === 'private' || kind === 'forgotten' || kind === 'replaced') {
    kv.data[SETTINGS_STORAGE_KEY] = JSON.stringify({
      ...current,
      privateMode: kind === 'private',
      hindsight:
        kind === 'forgotten' ? null : kind === 'replaced' ? { ...current.hindsight, bank: 'other' } : current.hindsight,
    })
  }
  resume(kind !== 'cancel')
  await settle()
  if (interrupt) {
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
    await settle()
    expect(top().textContent).toContain('送信しています')
    expect(top().textContent).not.toContain('前回の送信：')
    if (kind === 'interrupt') window.dispatchEvent(new Event('pagehide'))
    if (kind === 'disconnect') await env.store.update((s) => ({ ...s, hindsight: null }))
    if (kind === 'remove') await db.sessions.delete(id)
    await vi.waitFor(() => expect(request.mock.calls[0]?.[1].signal.aborted).toBe(true))
    await settle()
    expect(request).toHaveBeenCalledOnce()
    if (kind === 'remove') expect(await db.sessions.get(id)).toBeUndefined()
    else expect((await db.sessions.get(id))?.hindsight?.state).toBe('unknown')
    return
  }
  if (kind === 'success') await vi.waitFor(() => expect(top().textContent).toContain('受付済み'))
  if (['forgotten', 'private', 'replaced', 'readError'].includes(kind))
    await vi.waitFor(() => expect(top().textContent).toContain('送信を中止しました'))
  if (kind === 'changed') await vi.waitFor(() => expect(top().textContent).toContain('変わったため'))
  expect(request).toHaveBeenCalledTimes(kind === 'success' ? 1 : 0)
})
