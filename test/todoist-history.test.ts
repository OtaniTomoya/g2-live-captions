import { expect, it, vi } from 'vitest'
import { latestDeletion } from '../src/todoist-history'

const event = {
  id: 1,
  object_type: 'item',
  object_id: 'one',
  parent_project_id: 'work',
  event_type: 'deleted',
  event_date: '2024-05-01T10:00:00.000Z',
  extra_data: { content: '非公開' },
}
const version = 't' + Date.parse('2024-04-30T23:59:59Z') + '_' + 'a'.repeat(64)
const page = (results: object[], next_cursor: string | null = null) => ({ results, next_cursor })
const run = (read: (cursor?: string) => Promise<unknown>, v = version) =>
  latestDeletion('work', 'one', v, read, (s) => s === 'unsafe')
it('checks all pages regardless of order and drops all private activity fields', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(page([{ ...event, id: 2, event_type: 'added', event_date: '2024-01-01T00:00:00Z' }], 'two'))
    .mockResolvedValueOnce(page([event]))
  expect(await run(read)).toEqual({ id: 1, at: event.event_date })
  expect(read.mock.calls).toEqual([[undefined], ['two']])
})
it.each([
  page([event], 'bad cursor'),
  page([event], 'bad\ncursor'),
  page([]),
  {},
  { results: [event] },
  page([event, {}]),
  ...[' ', 'added\n', 'up\u0000dated'].map((event_type) =>
    page([event, { ...event, id: 2, event_type, event_date: '2024-01-01T00:00:00Z' }]),
  ),
  page([event, event]),
  page([{ ...event, id: Number.MAX_SAFE_INTEGER + 1 }]),
  page([{ ...event, event_date: '2999-06-01T00:00:00Z' }]),
  page([{ ...event, event_date: '2024-04-30T23:59:59Z' }]),
  page([{ ...event, event_date: '2024-02-31T00:00:00Z' }]),
  page([{ ...event, object_id: 'other' }]),
  page([{ ...event, parent_project_id: 'other' }]),
  page([{ ...event, object_type: 'project' }]),
  page([{ ...event, event_type: 'updated' }]),
  page([event], 'unsafe'),
  page([event, { ...event, id: 2, event_date: '2024-05-01T10:00:00.0009Z' }]),
])('refuses incomplete, malformed or ambiguous evidence %#', async (input) => {
  expect(await run(async () => input)).toBeUndefined()
})
it.each(['moved', 'added', 'updated', 'completed', 'uncompleted', 'unknown'])(
  'refuses deletion followed by %s',
  async (event_type) => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(page([event], 'two'))
      .mockResolvedValueOnce(page([{ ...event, id: 2, event_type, event_date: '2024-05-01T19:00:01+09:00' }]))
    expect(await run(read)).toBeUndefined()
  },
)
it('refuses a legacy binding before access', async () => {
  const read = vi.fn()
  expect(await run(read, 'a'.repeat(64))).toBeUndefined()
  expect(read).not.toHaveBeenCalled()
})
it.each([true, false])('bounds repeated or endless cursors %s', async (cycle) => {
  let id = 0
  const read = vi.fn(async () => page([{ ...event, id: ++id }], cycle ? 'same' : String(id)))
  expect(await run(read)).toBeUndefined()
  expect(read).toHaveBeenCalledTimes(cycle ? 2 : 5)
})
