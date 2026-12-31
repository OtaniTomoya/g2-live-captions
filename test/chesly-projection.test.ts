import { expect, it } from 'vitest'
import { projectMessages, unchangedMessages } from '../src/chesly-ask'
import { messagePage } from '../src/chesly-messages'
import { SettingsSchema } from '../src/config'

const settings = SettingsSchema.parse({})
const row = {
  fingerprint: 'test',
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
  [{ ...row, text: 'Authorization: Basic abc' }],
  [{ ...row, text: 'a'.repeat(32) }],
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

it('allows Basic plan in message prose', () => {
  expect(projectMessages([{ ...row, text: 'Basic plan' }], settings)).not.toBeNull()
})
const chat = {
  id: 'chat_1',
  type: 'dm' as const,
  name: null,
  account_id: 'acct_one',
  network: 'email' as const,
  is_archived: false,
  is_message_request: false,
  last_message_at: null,
}
const page = async (suffix: string, prefix = '朝'.repeat(2000)) =>
  (
    await messagePage(
      {
        messages: [{ ...row, chat_id: chat.id, deleted: false, sent_at: null, text: prefix + suffix }],
        next_cursor: null,
      },
      chat,
      () => false,
    )
  ).rows
it.each([' ', '\n', '　'])('projects exactly the displayed excerpt at a whitespace boundary %#', async (whitespace) => {
  const text = '😀'.repeat(1999)
  const rows = await page(whitespace + '続き', text)
  expect(rows[0]?.text).toBe(text)
  expect(projectMessages(rows, settings)).toEqual([{ self: false, text, truncated: true, edited: true }])
})
it('detects edits beyond the local excerpt without projecting the hidden suffix', async () => {
  const before = await page('明日')
  expect(JSON.stringify(before)).not.toContain('明日')
  expect(unchangedMessages(before, await page('明日'))).toBe(true)
  expect(unchangedMessages(before, await page('中止'))).toBe(false)
})
