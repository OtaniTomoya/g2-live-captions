import { expect, it, vi } from 'vitest'
import { briefKey, versionKey } from '../src/dashboard-package'
import { dashboardStorage, dirtyKey } from '../src/dashboard-storage'

function setup() {
  const values = new Map([
    [briefKey, '前回'],
    [versionKey, '1'],
  ])
  const set = vi.fn(async (k: string, v: string) => {
    values.set(k, v)
    return true
  })
  const markerValues = new Map<string, string>()
  const marker = {
    get: async (k: string) => markerValues.get(k) ?? '',
    set: async (k: string, v: string) => {
      markerValues.set(k, v)
      return true
    },
  }
  const kv = { get: async (k: string) => values.get(k) ?? '', set }
  // The CI Node 22 runtime lacks Web Locks. Keep the mock exclusive across callers.
  let tail = Promise.resolve()
  const locks =
    globalThis.navigator?.locks ??
    ({
      request(name: string, work: () => Promise<void>) {
        expect(name).toBe('g2-dashboard')
        const next = tail.then(work)
        tail = next.catch(() => {})
        return next
      },
    } as LockManager)
  return { values, set, markerValues, ...dashboardStorage(kv, kv, marker, locks) }
}
it('publishes only after staging and checking the text', async () => {
  const x = setup()
  await x.publish(async () => '次回')
  expect(x.set.mock.calls.map(([k, v]) => [k, v])).toEqual([
    [versionKey, ''],
    [briefKey, '次回'],
    [versionKey, '1'],
  ])
})
it.each([2, 3, 4, 5])('cancels at step %i', async (n) => {
  const x = setup()
  let i = 0
  await expect(x.publish(async () => (++i === n ? '取消' : '次回'))).rejects.toThrow()
  expect([...x.values.values()]).toEqual(['', ''])
})
it('still removes the text if disabling failed', async () => {
  const x = setup()
  x.set.mockResolvedValueOnce(false)
  await expect(x.clear()).rejects.toThrow()
  expect(x.values.get(briefKey)).toBe('')
})
it('holds a late write until cleanup can run', async () => {
  const x = setup()
  let resume = () => {}
  const later = new Promise<void>((r) => {
    resume = r
  })
  x.set.mockImplementationOnce(async (k, v) => {
    await later
    x.values.set(k, v)
    return true
  })
  const pending = x.publish(async () => '次回')
  await vi.waitFor(() => expect(x.set).toHaveBeenCalled())
  const clean = x.clear()
  resume()
  await Promise.all([pending, clean])
  expect([...x.values.values()]).toEqual(['', ''])
})
it('does not erase a newer generation on obsolete queued work', async () => {
  const x = setup()
  await x.publish(async () => '新しい許可')
  await expect(
    x.publish(async () => {
      throw Error()
    }),
  ).rejects.toThrow()
  expect([...x.values.values()]).toEqual(['新しい許可', '1'])
})
it('remembers an incomplete erase and retries before accepting updates', async () => {
  const x = setup()
  x.set.mockResolvedValueOnce(false)
  await expect(x.clear()).rejects.toThrow()
  expect(x.markerValues.get(dirtyKey)).toBe('1')
  await x.recover()
  expect([...x.values.values()]).toEqual(['', ''])
  expect(x.markerValues.get(dirtyKey)).toBe('')
})
it('removes a staged snapshot left behind after an interruption', async () => {
  const x = setup()
  x.markerValues.set(dirtyKey, '1')
  await x.recover()
  expect([...x.values.values()]).toEqual(['', ''])
  expect(x.markerValues.get(dirtyKey)).toBe('')
})
it('recovers unfinished cleanup before starting another publication', async () => {
  const x = setup()
  x.markerValues.set(dirtyKey, '1')
  await x.publish(async () => '次回')
  expect(x.set.mock.calls.map(([k, v]) => [k, v])).toEqual([
    [versionKey, ''],
    [briefKey, ''],
    [briefKey, '次回'],
    [versionKey, '1'],
  ])
})
it('discards staged text if a successful acknowledgment has no corresponding value', async () => {
  const x = setup()
  x.set
    .mockImplementationOnce(async (k, v) => {
      x.values.set(k, v)
      return true
    })
    .mockResolvedValueOnce(true)
  await expect(x.publish(async () => '次回')).rejects.toThrow()
  expect([...x.values.values()]).toEqual(['', ''])
})
it('checks the pending deletion under the lock before clearing a newer display', async () => {
  const x = setup()
  let pending = true
  const publishing = x.publish(async () => '新しい内容')
  const clearing = x.clear(async () => pending)
  pending = false
  await publishing
  await expect(clearing).rejects.toThrow()
  expect([...x.values.values()]).toEqual(['新しい内容', '1'])
})
it('never publishes without a native lock manager', async () => {
  const kv = { get: vi.fn(async () => ''), set: vi.fn(async () => true) }
  const dashboard = dashboardStorage(kv, kv, kv, undefined)
  await expect(dashboard.publish(async () => '内容')).rejects.toThrow()
  await dashboard.recover()
  expect(kv.set).not.toHaveBeenCalled()
})

it.each(['', 'あ'.repeat(171)])('preserves the previous brief on invalid input %#', async (input) => {
  const x = setup()
  await expect(x.publish(async () => input)).rejects.toThrow()
  expect(x.set).not.toHaveBeenCalled()
  expect([...x.values.values()]).toEqual(['前回', '1'])
})
