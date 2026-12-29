import { expect, it } from 'vitest'
import { projectMessages, unchangedMessages } from '../src/chesly-ask'
import { SettingsSchema } from '../src/config'

const settings = SettingsSchema.parse({})
const row = {
  id: 'msg_1',
  sender: { name: '機密', is_me: false },
  subject: '件名',
  at: null,
  text: '朝',
  truncated: false,
  edited: true,
}
it('includes only text and flags', () => {
  expect(projectMessages([row], settings)).toStrictEqual([{ self: false, text: '朝', truncated: false, edited: true }])
})
it.each([
  [],
  Array(11).fill(row),
  Array(4).fill({ ...row, text: '文'.repeat(1501) }),
  [{ ...row, text: 'Bearer abc' }],
  [{ ...row, text: 'Ｂｅａｒｅｒ abc' }],
  [{ ...row, text: 'sk-' + 'a'.repeat(20) }],
])('refuses invalid projections %#', (...rows) => {
  expect(projectMessages(rows, settings)).toBeNull()
})
it.each([
  { id: 'other' },
  { sender: { ...row.sender, is_me: true } },
  { text: '夜' },
  { edited: false },
  { truncated: true },
])('does not reuse confirmation for a change %#', (patch) => {
  expect(unchangedMessages([row], [{ ...row, ...patch }])).toBe(false)
})
it('allows unrelated messages but fails on duplicates', () => {
  expect(unchangedMessages([row], [{ ...row, id: 'msg_other' }, row])).toBe(true)
  expect(unchangedMessages([row], [row, row])).toBe(false)
})
