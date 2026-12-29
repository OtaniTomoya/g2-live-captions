import { expect, it } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { googleTaskObservation } from '../src/google-task-observation'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const base = { kind: 'tasks#task', id: 'remote', etag: '"revision-one"', title: '確認する', status: 'needsAction' }
const token = 'access-fixture'
const read = (patch: object) => googleTaskObservation({ ...base, ...patch }, settings, token)
it('keeps scheduled dates separate and drops notes, links and the raw version', async () => {
  const seen = await read({
    due: '2026-01-01T00:00:00+09:00',
    notes: 'private',
    links: [{ link: 'private' }],
    hidden: true,
    status: 'completed',
  })
  expect(seen).toEqual({
    remote: 'remote',
    version: expect.stringMatching(/^[0-9a-f]{64}$/),
    scheduled: true,
    value: { title: base.title, done: true, due: null },
  })
  expect((await read({ etag: 'revision-one' }))?.version).not.toEqual(seen?.version)
})
it('imports a complete deadline without timezone conversion', async () => {
  expect(await read({ deadline: { date: { year: 2028, month: 2, day: 29 } } })).toMatchObject({
    value: { due: '2028-02-29' },
    scheduled: false,
  })
})
it('accepts explicit versioned tombstones without a title or status', async () => {
  expect(await read({ deleted: true, status: undefined, title: undefined })).toMatchObject({ value: 'deleted' })
})
it.each([
  { deleted: 'true' },
  { deleted: true, etag: '' },
  { deleted: true, assignmentInfo: {} },
  { assignmentInfo: null },
  { recurrence: [] },
  { recurringTaskId: 'r' },
  { id: token },
  { etag: token },
  { title: 'access-⠀fixture' },
  { title: '⠀' },
  { title: 'a'.repeat(1025) },
  { status: 'open' },
  { deadline: null },
  { deadline: {} },
  { deadline: { date: { year: 2027, month: 2, day: 29 } } },
  { deadline: { date: { month: 1, day: 1 } } },
  { due: 'yesterday' },
  { id: '../other' },
  { etag: '*' },
  { etag: 'W/"a"' },
])('treats unsupported row %i as missing', async (patch) => {
  expect(await read(patch)).toBeUndefined()
})
it('refuses all reads in private mode', async () => {
  expect(await googleTaskObservation(base, { ...settings, privateMode: true }, token)).toBeUndefined()
})
