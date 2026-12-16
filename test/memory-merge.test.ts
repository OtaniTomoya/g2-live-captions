import 'fake-indexeddb/auto'
import { expect, it } from 'vitest'
import { type Card, type Choice, combine, plan, type Todo } from '../src/memory-merge'

const card: Card = { kind: '人物', title: 'Ａ　佐藤', body: '営業' }
const other: Card = { ...card, title: 'a佐藤', body: '技術' }
const task: Todo = { kind: 'やること', title: '送付', category: '個人', urgent: false, due: null, done: true }
it('distinguishes namesakes and permits only explicitly chosen appends', () => {
  const initial = plan([], [card, other, { ...card, kind: '場所' }], new Map())
  expect(initial.writes.size).toBe(2)
  expect(initial.rows[1]?.choice).toBe('skip')
  const choices = new Map<number, Choice>([[1, { merge: 'new:0' }]])
  const updated = plan([], [card, other], choices)
  expect(updated.writes.get('new:0')).toMatchObject({ title: card.title, body: '営業\n技術' })
  expect(updated.rows[1]?.prior[0]?.item).toEqual(card)
  choices.set(0, 'skip')
  expect(plan([], [card, other], choices).invalid).toBe(true)
})
it.each(['status', 'category', 'linked', 'date', 'compatible'])('checks task collision %s', (why) => {
  const existing = { key: 'saved', item: { ...task, due: '2026-12-20' }, locked: why === 'linked' }
  const row: Todo = {
    ...task,
    urgent: true,
    category: why === 'category' ? '仕事' : '個人',
    done: why !== 'status',
    due: why === 'date' ? '2026-12-21' : null,
  }
  const result = plan([existing], [row], new Map([[0, { merge: 'saved' }]]))
  expect(result.invalid).toBe(why !== 'compatible')
  if (!result.invalid) expect(result.writes.get('saved')).toEqual({ ...existing.item, urgent: true })
  else expect(result.writes.size).toBe(0)
})
it('checks aggregate append sizes and prior preview immutability', () => {
  const input = [card, { ...card, body: '文'.repeat(3997) }, other]
  const result = plan(
    [],
    input,
    new Map([
      [1, { merge: 'new:0' }],
      [2, { merge: 'new:0' }],
    ]),
  )
  expect(result.rows[1]?.merged).toBeDefined()
  expect(result.invalid).toBe(true)
  expect(result.rows[1]?.prior[0]?.item).toEqual(card)
})
it('does not repeat an earlier multiline addition on reimport', () => {
  const saved = { key: 'id', item: { ...card, body: '営業\n技術\n開発\n海外' } }
  expect(combine(saved, { ...other, body: '技術\n開発' })).toEqual(saved.item)
  expect(combine(saved, { ...other, body: '術' })).toEqual({ ...saved.item, body: saved.item.body + '\n術' })
})
it('appends only distinct lines across a partial overlap', () => {
  expect(combine({ key: '1', item: { ...card, body: '営業\n技術' } }, { ...other, body: '技術\n海外' })).toMatchObject({
    body: '営業\n技術\n海外',
  })
})
it('preserves indentation and remains stable across repeated imports', () => {
  const more = { ...other, body: '営業\n\n　海外' }
  const merged = combine({ key: '1', item: card }, more)!
  expect(merged).toMatchObject({ body: '営業\n　海外' })
  expect(combine({ key: '1', item: merged }, more)).toEqual(merged)
})
