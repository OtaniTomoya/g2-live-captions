// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { TASKS_SCOPE } from '../src/calendar-connection'
import { newResetId } from '../src/config'
import { TASKS_WORKERS } from '../src/providers'
import { configured, harness } from './helpers/ui'

const origin = 'https://tasks.invalid'
const workers = TASKS_WORKERS as Set<string>
const envelope = 'A'.repeat(16) + '.' + 'b'.repeat(32)
const record = { origin, envelope, generation: newResetId() }
const token = { access: 'access-fixture', scope: TASKS_SCOPE, envelope, expiresIn: 60 }
const response = (value: unknown) => new Response(JSON.stringify(value))
const send = vi.fn<typeof fetch>()
beforeEach(() => {
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', send.mockReset())
})
afterEach(() => {
  workers.delete(origin)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

import { googleTasksClient } from '../src/calendar-connection'
import { startLayout } from '../src/glasses/layout'
import { taskLens } from '../src/google-task-lens'
import { IdleHub } from '../src/lifecycle/hub'

async function setup() {
  const h = await harness({ ...configured(), googleTasks: record })
  await h.db.googleTasksEpoch.put({ id: 'current', revision: record.generation })
  const port = taskLens()
  port.bind(h.env.store)
  const hub = new IdleHub(h.db, Date.now, vi.fn(), false, undefined, port)
  const settings = h.store.get().settings
  const frame = () =>
    hub.frame(
      { layout: startLayout(), text: { main: '', status: '重要' }, images: {} },
      { ...settings.hub, style: 'plain', tools: ['tasks'] },
    )
  frame()
  hub.input({ kind: 'click' })
  expect(frame().text.main).toContain('全リスト')
  expect(send).not.toHaveBeenCalled()
  return { h, hub, frame, port }
}
it.each(['disconnect', 'privacy', 'leave', 'pagehide', 'stop', 'epoch'])(
  'cancels in-flight lens access on %s',
  async (reason) => {
    const { h, hub, frame, port } = await setup()
    try {
      send.mockResolvedValueOnce(response(token)).mockImplementationOnce(() => new Promise(() => {}))
      hub.input({ kind: 'click' })
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
      expect(frame().text.main).toContain('読み込み中')
      if (reason === 'disconnect') await h.store.update((s) => ({ ...s, googleTasks: null }))
      if (reason === 'privacy') await h.store.update((s) => ({ ...s, privateMode: true }))
      if (reason === 'leave') hub.leave()
      if (reason === 'pagehide') window.dispatchEvent(new Event('pagehide'))
      if (reason === 'stop') googleTasksClient(h.env.store).stop()
      if (reason === 'epoch') await h.db.googleTasksEpoch.put({ id: 'current', revision: null })
      await vi.waitFor(() => expect(send.mock.calls[1]![1]?.signal?.aborted).toBe(true))
      expect(frame().text.trigger).toBeUndefined()
      if (reason === 'disconnect' || reason === 'privacy') {
        expect(port.available()).toBe(false)
        expect(frame().text.main).not.toContain('全リスト')
      }
    } finally {
      hub.leave()
    }
  },
)
it('uses the verified phone credential without selecting a sync list', async () => {
  const { h, hub, frame } = await setup()
  try {
    send.mockResolvedValueOnce(response(token))
    await googleTasksClient(h.env.store).token()
    send
      .mockResolvedValueOnce(response({ id: 'home', title: '自宅' }))
      .mockResolvedValueOnce(response({ kind: 'tasks#taskLists' }))
      .mockResolvedValueOnce(response({ kind: 'tasks#tasks' }))
    hub.input({ kind: 'click' })
    await vi.waitFor(() => expect(frame().text.main).toContain('未完了なし'))
    expect(frame().text.status).toBe('重要')
    expect(send.mock.calls.slice(1).map((call) => call[1]?.method)).toEqual(['GET', 'GET', 'GET'])
    expect(await h.db.taskSelections.count()).toBe(0)
  } finally {
    hub.leave()
  }
})
