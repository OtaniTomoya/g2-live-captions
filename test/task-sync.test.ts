import { expect, it } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { compareLinkedTask, type Observation, proposeNewTask, taskObservation } from '../src/task-sync'

const base = { title: '資料を確認', done: false, due: '2026-12-31' }
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const edit = { ...base, title: '資料を送る' }
const done = { ...base, done: true }
const clear = { ...base, due: null }
const plan = (local: Observation, remote: Observation) => compareLinkedTask(local, remote, base, settings)

it('combines independent edits without replacing unrelated values', () => {
  const value = { ...edit, done: true, due: null }
  const both = { ...done, due: null }
  expect(plan(edit, both)).toEqual({ kind: 'updateBoth', value })
  expect(plan(both, edit)).toEqual({ kind: 'updateBoth', value })
  expect(plan(both, value)).toEqual({ kind: 'updateLocal', value })
  expect(plan(value, both)).toEqual({ kind: 'updateRemote', value })
  expect(plan(value, value)).toEqual({ kind: 'same' })
  expect(plan(clear, base)).toEqual({ kind: 'updateRemote', value: clear })
  expect(compareLinkedTask(base, done, done, settings)).toEqual({ kind: 'updateRemote', value: base })
})
it('blocks divergent changes to the same fields', () => {
  expect(plan({ ...edit, due: null }, { ...base, title: '別の資料', due: '2027-01-01' })).toEqual({
    kind: 'conflict',
    fields: ['title', 'due'],
  })
  expect(compareLinkedTask(edit, base, undefined, settings)).toEqual({ kind: 'conflict', fields: ['title'] })
})
it.each(['missing', 'deleted', base, edit, clear, done] as const)('never infers deletion from absence %j', (value) => {
  expect(plan(value, 'missing')).toEqual({ kind: 'skip' })
  expect(plan('missing', value)).toEqual({ kind: 'skip' })
  expect(compareLinkedTask(value, 'deleted', undefined, settings)).toEqual({ kind: 'skip' })
  expect(compareLinkedTask('deleted', value, undefined, settings)).toEqual({ kind: 'skip' })
})
it('only proposes explicit deletion against an unchanged peer', () => {
  expect(compareLinkedTask('deleted', base, base, settings, true)).toEqual({ kind: 'deleteRemote' })
  expect(compareLinkedTask(base, 'deleted', base, settings, true)).toEqual({ kind: 'deleteLocal' })
  expect(plan('deleted', 'deleted')).toEqual({ kind: 'forget' })
  for (const changed of [edit, done, clear]) {
    expect(compareLinkedTask('deleted', changed, base, settings, true)).toEqual({
      kind: 'conflict',
      fields: ['deletion'],
    })
    expect(compareLinkedTask(changed, 'deleted', base, settings, true)).toEqual({
      kind: 'conflict',
      fields: ['deletion'],
    })
  }
})
it('keeps local context out of a new task', () => {
  const row = {
    ...base,
    status: 'open' as const,
    category: '家庭' as const,
    urgent: true,
    id: '1',
    revision: 2,
    createdAt: 1,
    sessionId: 'local',
  }
  expect(proposeNewTask('local', taskObservation(row), settings)).toEqual({ kind: 'createRemote', value: base })
  expect(proposeNewTask('remote', edit, settings)).toEqual({ kind: 'createLocal', value: edit })
  expect(taskObservation({ ...row, status: 'dismissedDone' })).toBe('missing')
  expect(taskObservation({ ...row, status: 'dismissed' })).toBe('missing')
  expect(taskObservation(undefined)).toBe('missing')
})
it.each([
  { title: ' ' },
  { title: '題名 ' },
  { title: 'g2dav_' + 'x'.repeat(43) },
  { due: '2026-02-29' },
  { title: '題'.repeat(2001) },
  { urgent: true },
])('does not propose unsafe changes %#', (patch) => {
  const invalid = { ...base, ...patch }
  expect(proposeNewTask('local', invalid, settings).kind).toBe('skip')
  expect(plan(invalid, base).kind).toBe('skip')
  expect(plan(edit, invalid).kind).toBe('skip')
  expect(compareLinkedTask(edit, done, invalid, settings).kind).toBe('skip')
})
it('suppresses sync plans in private mode', () => {
  const privateMode = { ...settings, privateMode: true }
  expect(proposeNewTask('remote', edit, privateMode).kind).toBe('skip')
  expect(compareLinkedTask(edit, done, base, privateMode).kind).toBe('skip')
})
it('requires evidence that even non-shared fields of the surviving task are unchanged', () => {
  for (const [local, remote] of [
    [base, 'deleted'],
    ['deleted', base],
  ] as const) {
    expect(plan(local, remote)).toEqual({ kind: 'conflict', fields: ['deletion'] })
  }
})
it('converges after merging independent changes in either direction', () => {
  const variants = [base.title, edit.title].flatMap((title) =>
    [base.due, null].flatMap((due) => [false, true].map((done) => ({ title, due, done }))),
  )
  for (const a of variants)
    for (const b of variants) {
      const merged = { title: a.title === base.title ? b.title : a.title, due: a.due && b.due, done: a.done || b.done }
      const result = plan(a, b)
      const localChanged = a.title !== merged.title || a.due !== merged.due || a.done !== merged.done
      const remoteChanged = b.title !== merged.title || b.due !== merged.due || b.done !== merged.done
      const kind = localChanged
        ? remoteChanged
          ? 'updateBoth'
          : 'updateLocal'
        : remoteChanged
          ? 'updateRemote'
          : 'same'
      expect(result).toEqual(kind === 'same' ? { kind } : { kind, value: merged })
      expect(plan(merged, merged)).toEqual({ kind: 'same' })
    }
})
