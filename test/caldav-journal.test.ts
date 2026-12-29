import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { deletionEvent } from '../src/caldav-evidence'
import { deletionJournal, taskJournalHandler } from '../worker/caldav/caldav-journal'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const list = 'work',
  member = 'one.ics',
  uid = 'unique-id',
  etag = '"rev1"'
const remote = hash(JSON.stringify([list, member, uid])),
  version = hash(etag)
const success = async () => ({ response: new Response(null, { status: 204 }), deleted: { uid, etag } })
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})
it('issues an opaque receipt only for the authenticated collection and invalidates before recreation', async () => {
  const j = deletionJournal()
  await j.mutate(list, member, 'DELETE', success)
  const receipt = await j.read(list)
  expect(receipt.headers.get('Cache-Control')).toBe('no-store')
  const raw = await receipt.text()
  expect(raw).not.toMatch(/one\.ics|unique-id|rev1/)
  expect(deletionEvent(JSON.parse(raw), list, remote, version)).toBeTruthy()
  expect(await (await j.read('other')).json()).toEqual({ list: 'other', removed: [] })
  await expect(
    j.mutate(list, member, 'PUT', async () => {
      throw Error()
    }),
  ).rejects.toThrow()
  expect(await (await j.read(list)).json()).toEqual({ list, removed: [] })
})
it.each([200, 202, 404, 412, 500])('does not certify %s', async (status) => {
  const j = deletionJournal()
  await j.mutate(list, member, 'DELETE', async () => ({
    response: new Response(null, { status }),
    deleted: { uid, etag },
  }))
  expect(await (await j.read(list)).json()).toEqual({ list, removed: [] })
})
it.each([undefined, { uid, etag: 'W/"v1"' }, { uid: '', etag }])(
  'rejects an unverified prior resource %#',
  async (deleted) => {
    const j = deletionJournal()
    await j.mutate(list, member, 'DELETE', async () => ({
      response: new Response(null, { status: 204 }),
      ...(deleted ? { deleted } : {}),
    }))
    expect(await (await j.read(list)).json()).toEqual({ list, removed: [] })
  },
)
it('blocks overlapping writes and evidence reads until commit finishes', async () => {
  const j = deletionJournal()
  await j.mutate(list, member, 'DELETE', async () => {
    await expect(j.read(list)).rejects.toThrow()
    const second = vi.fn(success)
    await expect(j.mutate(list, member, 'PUT', second)).rejects.toThrow()
    expect(second).not.toHaveBeenCalled()
    return success()
  })
})
it('bounds the number and lifetime of receipts and forgets them on restart', async () => {
  const j = deletionJournal()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
  for (let n = 0; n < 101; n++) await j.mutate(list, n + '.ics', 'DELETE', success)
  expect((await (await j.read(list)).json()).removed).toHaveLength(100)
  expect((await (await deletionJournal().read(list)).json()).removed).toHaveLength(0)
  clock.mockReturnValue(86400100)
  expect((await (await j.read(list)).json()).removed).toHaveLength(0)
})
it('invalidates even on a different member PUT but keeps unrelated collections', async () => {
  const journal = deletionJournal()
  await journal.mutate(list, member, 'DELETE', success)
  await journal.mutate('another', member, 'DELETE', success)
  await journal.mutate(list, 'new.ics', 'PUT', success)
  expect(await (await journal.read(list)).json()).toEqual({ list, removed: [] })
  expect((await (await journal.read('another')).json()).removed).toHaveLength(1)
})
it('expires without any traffic, cancelling stale timers on replacement and recreation', async () => {
  vi.useFakeTimers()
  const j = deletionJournal()
  await j.mutate(list, member, 'DELETE', success)
  vi.advanceTimersByTime(1000)
  await j.mutate(list, member, 'DELETE', success)
  expect(vi.getTimerCount()).toBe(1)
  vi.advanceTimersByTime(86400000 - 1000)
  expect((await (await j.read(list)).json()).removed).toHaveLength(1)
  vi.advanceTimersByTime(1000)
  expect(vi.getTimerCount()).toBe(0)
  expect((await (await j.read(list)).json()).removed).toHaveLength(0)
  await j.mutate(list, member, 'DELETE', success)
  await j.mutate(list, member, 'PUT', success)
  expect(vi.getTimerCount()).toBe(0)
})
it.each([-1000, 86400000])(
  'invalidates on wall clock changes even if the monotonic clock stops (%i)',
  async (delta) => {
    vi.useFakeTimers()
    const j = deletionJournal()
    await j.mutate(list, member, 'DELETE', success)
    vi.setSystemTime(Date.now() + delta)
    expect((await (await j.read(list)).json()).removed).toHaveLength(0)
    vi.setSystemTime(Date.now() - delta)
    expect((await (await j.read(list)).json()).removed).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  },
)
it.each(['ok', 'wrong-tag', 'denied', 'failed', 'not-found', 'wrong-method', 'wrong-path', 'error'])(
  'server route %s',
  async (mode) => {
    const read = vi.fn(async () => (mode === 'not-found' ? null : { uid, etag }))
    const del = vi.fn(async () => new Response(null, { status: mode === 'failed' ? 412 : 204 }))
    const handler = taskJournalHandler({
      authorize: async () => {
        if (mode === 'error') throw Error('private')
        return mode !== 'denied'
      },
      current: read,
      conditionalDelete: del,
      conditionalPut: async () => new Response(null, { status: 201 }),
    })
    const base = 'https://tasks.example.invalid/tasks/work/'
    const req = new Request(base + (mode === 'wrong-path' ? 'nested/' : '') + member, {
      method: mode === 'wrong-method' ? 'POST' : 'DELETE',
      headers: { 'If-Match': mode === 'wrong-tag' ? '"other"' : etag },
    })
    const response = await handler(req)
    expect(response.status).toBe(
      mode === 'ok'
        ? 204
        : mode === 'error'
          ? 503
          : mode === 'denied'
            ? 403
            : mode === 'not-found' || mode === 'wrong-path'
              ? 404
              : mode === 'wrong-method'
                ? 405
                : 412,
    )
    expect(await response.text()).toBe('')
    expect(del).toHaveBeenCalledTimes(mode === 'ok' || mode === 'failed' ? 1 : 0)
    const records = () => handler(new Request(base + '.deleted.json'))
    if (mode === 'denied' || mode === 'error') {
      expect(read).not.toHaveBeenCalled()
      expect((await records()).status).toBe(response.status)
      return
    }
    const report = await (await records()).json()
    expect(!!deletionEvent(report, list, remote, version)).toBe(mode === 'ok')
    if (mode === 'ok') {
      expect((await handler(new Request(base + 'other.ics', { method: 'PUT' }))).status).toBe(201)
      expect((await (await records()).json()).removed).toHaveLength(0)
    }
  },
)

it.each(['wall', 'monotonic', 'read', 'failed-write'])(
  'invalidates all lists after a partial rollback (%s)',
  async (mode) => {
    vi.useFakeTimers()
    const wall = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const monotonic = vi.spyOn(performance, 'now').mockReturnValue(1000)
    const j = deletionJournal()
    await j.mutate(list, member, 'DELETE', success)
    monotonic.mockReturnValue(3000)
    wall.mockReturnValue(3000)
    if (mode === 'read') await j.read('another')
    else if (mode === 'failed-write')
      await j.mutate('another', member, 'PUT', async () => ({ response: new Response(null, { status: 412 }) }))
    else await j.mutate('another', member, 'DELETE', success)
    if (mode === 'monotonic') monotonic.mockReturnValue(2000)
    else wall.mockReturnValue(2000)
    expect((await (await j.read(list)).json()).removed).toHaveLength(0)
    wall.mockReturnValue(4000)
    monotonic.mockReturnValue(4000)
    expect((await (await j.read('another')).json()).removed).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  },
)
