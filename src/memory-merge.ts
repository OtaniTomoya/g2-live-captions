import { z } from 'zod'
import { noteFields } from './notes'
import { memoryKey } from './people'
import { type TaskFields, taskFields } from './tasks'
export type Card = { kind: '人物' | '出来事' | '場所' | 'アイデア'; title: string; body: string }
export type Todo = TaskFields & { kind: 'やること'; done: boolean }
export type Item = Card | Todo
export type Candidate = { key: string; item: Item; locked?: boolean }
export type Choice = 'new' | 'skip' | { merge: string }
export const match = (item: Item) => item.kind + ' ' + memoryKey(item.title).replace(/\s+/gu, '')
export function combine(a: Candidate, b: Item): Item | undefined {
  if (a.locked || match(a.item) !== match(b)) return
  const value = a.item
  if (value.kind === 'やること' || b.kind === 'やること') {
    if (
      value.kind !== 'やること' ||
      b.kind !== 'やること' ||
      value.category !== b.category ||
      value.done !== b.done ||
      (value.due && b.due && value.due !== b.due)
    )
      return
    return { ...value, due: value.due ?? b.due, urgent: value.urgent || b.urgent }
  }
  const lines = new Set(value.body.split('\n'))
  const added: string[] = []
  let blanks: string[] = []
  for (const line of b.body.split('\n')) {
    if (!line.trim()) {
      blanks.push(line)
      continue
    }
    if (!lines.has(line)) {
      lines.add(line)
      if (added.length) added.push(...blanks)
      added.push(line)
    }
    blanks = []
  }
  const additions = added.join('\n')
  const body = [value.body, additions].filter(Boolean).join('\n')
  if (Array.from(body).length > 4000) return
  return { ...value, body }
}
export function plan(existing: Candidate[], input: Item[], choices: Map<number, Choice>, focus?: number) {
  const groups = new Map<string, Candidate[]>()
  const add = (r: Candidate) => {
    const k = match(r.item)
    const list = groups.get(k) ?? []
    list.push(r)
    groups.set(k, list)
  }
  for (const e of existing) add(e)
  const writes = new Map<string, Item>()
  const rows = input.map((item, i) => {
    const candidates = groups.get(match(item)) ?? []
    const count = candidates.length
    const previous = () => (focus === undefined || focus === i ? candidates.slice() : [])
    const choice = choices.get(i) ?? (candidates.length ? 'skip' : 'new')
    if (choice === 'new') {
      const key = 'new:' + i
      const prior = previous()
      add({ key, item })
      writes.set(key, item)
      return { choice, count, prior }
    }
    if (choice === 'skip') return { choice, count, prior: previous() }
    const at = candidates.findIndex((e) => e.key === choice.merge)
    const before = candidates[at]
    const merged = before && combine(before, item)
    if (!merged) return { choice, count, invalid: true, prior: previous() }
    const prior = previous()
    candidates[at] = { key: choice.merge, item: merged }
    if (
      merged.kind === 'やること'
        ? before.item.kind === 'やること' && (before.item.urgent !== merged.urgent || before.item.due !== merged.due)
        : before.item.kind !== 'やること' && before.item.body !== merged.body
    )
      writes.set(choice.merge, merged)
    return { choice, count, prior, merged }
  })
  return { rows, writes, invalid: rows.some((r) => r.invalid) }
}
function flag(s: string) {
  const value = s.normalize('NFKC').trim().toLowerCase()
  if (['1', 'true', 'yes', 'はい'].includes(value)) return true
  if (['', '0', 'false', 'no', 'いいえ'].includes(value)) return false
  throw Error('flag')
}
export const cardFields = noteFields.extend({ body: z.union([z.literal(''), noteFields.shape.body]) })
export function entry(
  kind: Item['kind'],
  title: string,
  body: string,
  category = '',
  due = '',
  urgent = '',
  done = '',
): Item {
  if (kind === 'やること') {
    if (body) throw Error('fields')
    const fields = taskFields.safeParse({ title, category: category || '個人', due: due || null, urgent: flag(urgent) })
    if (!fields.success) throw Error('task')
    return { kind, ...fields.data, done: flag(done) }
  }
  if (category || due || urgent || done) throw Error('fields')
  const fields = cardFields.safeParse({ title, body })
  if (!fields.success) throw Error('card')
  return { kind, ...fields.data }
}
