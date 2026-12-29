import { expect, it } from 'vitest'
import { deletionEvent } from '../src/caldav-evidence'

const remote = '1'.repeat(64),
  version = '2'.repeat(64),
  event = crypto.randomUUID()
const row = { remote, version, event }
const list = 'work'
it('accepts a unique receipt only for the bound task and last verified ETag', () => {
  expect(deletionEvent({ list, removed: [row] }, list, remote, version)).toBe(event)
})
it.each([
  { list, removed: [] },
  { list: 'other', removed: [row] },
  { list, removed: [{ ...row, version: remote }] },
  { list, removed: [{ ...row, remote: version }] },
  { list, removed: [row, { ...row, event: crypto.randomUUID() }] },
  { list, removed: [row, { ...row, remote: version }] },
  { list, removed: [{ ...row, event: '404' }] },
  { list, removed: [{ ...row, title: 'unexpected' }] },
  { list, removed: [row], truncated: true },
  {
    list,
    removed: [
      row,
      ...Array.from({ length: 100 }, (_, n) => ({
        remote: n.toString(16).padStart(64, '0'),
        version,
        event: crypto.randomUUID(),
      })),
    ],
  },
  { status: 404 },
  null,
])('rejects ambiguous or absent evidence %#', (input) => {
  expect(deletionEvent(input, list, remote, version)).toBeNull()
})
