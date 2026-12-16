import 'fake-indexeddb/auto'
import { expect, it } from 'vitest'
import { parseSettings } from '../src/config'
import { AppDB, deleteAllData } from '../src/db'
import { type Item, plan, type Todo } from '../src/memory-merge'
import { editCard, preview, save } from '../src/memory-store'

const settings = parseSettings('{}')
it.each(['ok', 'erase', 'change', 'abort', 'collision', 'deleting', 'conflict', 'late'])(
  'commits reviewed data as one unit %s',
  async (mode) => {
    const db = new AppDB(crypto.randomUUID())
    try {
      const before = await preview(db)
      const input: Item[] = [
        { kind: '人物', title: '青葉', body: '営業' },
        { kind: 'やること', title: '返信', category: '仕事', due: null, urgent: false, done: true },
      ]
      let active = true
      const write = () => save(db, before.stamp, input, new Map(), () => active, settings)
      if (mode === 'erase') await deleteAllData(db)
      if (mode === 'deleting') await db.deletion.add({ scope: 'all', id: '1' })
      if (mode === 'change')
        await db.tasks.add({
          id: '1',
          title: '返信',
          category: '仕事',
          due: null,
          urgent: false,
          status: 'done',
          revision: 1,
          createdAt: 1,
        })
      if (mode === 'abort')
        db.cards.hook('creating', () => {
          active = false
        })
      if (mode === 'late')
        db.tasks.hook('creating', () => {
          active = false
        })
      if (mode === 'conflict')
        db.tasks.hook('creating', () => {
          throw Error('quota')
        })
      if (mode === 'collision') {
        const result = await Promise.allSettled([write(), write()])
        expect(result.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
      } else if (mode === 'ok') await write()
      else await expect(write()).rejects.toThrow()
      const success = mode === 'ok' || mode === 'collision'
      expect(await db.cards.count()).toBe(success ? 1 : 0)
      expect(await db.tasks.count()).toBe(success || mode === 'change' ? 1 : 0)
      if (success) {
        const after = await preview(db)
        expect(plan(after.list, input, new Map()).writes.size).toBe(0)
        expect(after.tasks[0]).toMatchObject({ status: 'done', imported: true })
        await save(
          db,
          after.stamp,
          [
            { kind: '人物', title: '青葉', body: '東口' },
            { ...(input[1] as Todo), urgent: true },
          ],
          new Map([
            [0, { merge: after.list[0]!.key }],
            [1, { merge: after.list[1]!.key }],
          ]),
          () => true,
          settings,
        )
        expect((await db.cards.toArray())[0]?.body).toBe('営業\n東口')
        expect((await db.tasks.toArray())[0]).toMatchObject({ urgent: true, revision: 2, status: 'done' })
      }
    } finally {
      await db.delete()
    }
  },
)
it('clears all independent cards on full erasure', async () => {
  const db = new AppDB(crypto.randomUUID())
  try {
    const before = await preview(db)
    await save(db, before.stamp, [{ kind: '出来事', title: '会議', body: '明日' }], new Map(), () => true, settings)
    await deleteAllData(db)
    expect(await db.cards.count()).toBe(0)
  } finally {
    await db.delete()
  }
})
it('rejects stale or sensitive edits and removes only the reviewed version', async () => {
  const db = new AppDB(crypto.randomUUID())
  try {
    const item = { kind: '場所' as const, title: '東口', body: '集合' }
    const before = await preview(db)
    await save(db, before.stamp, [item], new Map(), () => true, settings)
    const saved = (await db.cards.toArray())[0]!
    const edit = (body: string) => editCard(db, saved, { ...item, body }, () => true, settings)
    await expect(edit('a'.repeat(40))).rejects.toThrow('credential')
    await edit('移動')
    await expect(editCard(db, saved, null, () => true, settings)).rejects.toThrow()
    const latest = (await db.cards.toArray())[0]!
    expect(latest.body).toBe('移動')
    await editCard(db, latest, null, () => true, settings)
    expect(await db.cards.count()).toBe(0)
  } finally {
    await db.delete()
  }
})

import { session } from './helpers/lifecycle'

it('treats saved participants, places and marked speech as read-only candidates', async () => {
  const db = new AppDB(crypto.randomUUID())
  try {
    const id = await db.segments.add({ sessionId: 'a', at: 10, text: '旧', editedText: '案', speaker: 'other' })
    await db.sessions.add({
      ...session('a'),
      endedAt: 50,
      participants: [{ id: crypto.randomUUID(), name: '青葉' }],
      marks: { アイデア: [id!] },
    })
    await db.places.add({ sessionId: 'a', kind: 'label', label: '東口', version: 'v' })
    const current = await preview(db)
    const input: Item[] = [
      { kind: '人物', title: '青 葉', body: '' },
      { kind: '場所', title: '東口', body: '' },
      { kind: 'アイデア', title: '案', body: '' },
    ]
    const result = plan(current.list, input, new Map())
    expect(result.writes.size).toBe(0)
    for (const r of result.rows) expect(r.prior[0]?.locked).toBe(true)
  } finally {
    await db.delete()
  }
})
