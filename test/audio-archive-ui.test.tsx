// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { storeAudio } from '../src/audio/archive'
import { finalizeSession } from '../src/db'
import { AudioControl, SavedAudio } from '../src/ui/audio-archive'
import { Page } from '../src/ui/common'
import { session } from './helpers/lifecycle'
import { byText, click, harness, settle, top } from './helpers/ui'

it.each([false, true])('requires explicit consent %s before starting storage', async (ok) => {
  const { env, overlays, controller } = await harness()
  await controller.startSession({ modeId: 'conversation', mic: 'phone' })
  const start = vi.fn(() => true)
  Object.assign(controller, { beginAudioArchive: start })
  env.nav.push(
    <Page title="会話">
      <AudioControl live={{ ...controller.getState().live!, audioConsent: 'token' }} />
    </Page>,
  )
  await settle()
  overlays.confirmAnswers.push(ok)
  await click(byText('音声も保存する', 'ion-button'))
  expect(overlays.confirmMessages.at(-1)).toContain('全員の同意')
  expect(start.mock.calls).toEqual(ok ? [['token']] : [])
})
it.each(['delete', 'hide', 'navigate', 'host', 'cover'])('releases prepared playback on %s', async (kind) => {
  const { env, db } = await harness()
  await db.sessions.add(session('a'))
  await storeAudio(db, 'a', 0, 'sample', 1000, new AbortController().signal, { at: 2000, pcm: new Int16Array(16000) })
  await finalizeSession(db, 'a', 3000)
  const host = new AbortController()
  Object.assign(env.controller, { playbackSignal: host.signal })
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  try {
    env.nav.push(
      <Page title="会話">
        <SavedAudio id="a" />
      </Page>,
    )
    await settle(20)
    await click(byText('0〜1秒', 'ion-button'))
    await vi.waitFor(() => expect(top().querySelector('audio')?.src).toMatch(/^blob:/))
    const url = top().querySelector('audio')!.src
    if (kind === 'delete') await click(byText('音声を削除', 'ion-button'))
    if (kind === 'host') host.abort()
    if (kind === 'cover') top().dispatchEvent(new Event('ionViewWillLeave'))
    if (kind === 'hide') window.dispatchEvent(new Event('pagehide'))
    if (kind === 'navigate') env.nav.selectTab('settings')
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(url))
    expect(await db.audioChunks.count()).toBe(kind === 'delete' ? 0 : 1)
    expect(await db.sessions.get('a')).toBeDefined()
  } finally {
    revoke.mockRestore()
  }
})

import { endFromPhone } from '../src/ui/live'

it('warns about archive failure instead of reporting success on end', async () => {
  const { env, controller, overlays } = await harness()
  await controller.startSession({ modeId: 'conversation', mic: 'phone' })
  Object.assign(controller, { end: async () => 'audioFailed' })
  await endFromPhone(env, controller.getState().live!.id)
  expect(overlays.toasts.at(-1)?.message).toContain('音声の一部または全部を保存できませんでした')
})

it('warns before ending a session with an unfinished remote transfer', async () => {
  const { env, controller, overlays } = await harness()
  await controller.startSession({ modeId: 'conversation', mic: 'phone' })
  const state = controller.getState()
  vi.spyOn(controller, 'getState').mockReturnValue({ ...state, live: { ...state.live!, transferring: true } })
  overlays.confirmAnswers.push(false)
  await endFromPhone(env, state.live!.id)
  expect(overlays.confirmMessages.at(-1)).toContain('終了すると転送を中断')
})
