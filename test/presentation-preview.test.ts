import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { parseSettings } from '../src/config'
import { presentationDocuments } from '../src/cues/references'
import { AppDB } from '../src/db'
import { changeFile, library } from '../src/files'
import { type ReferenceInput, rankReferences } from '../src/reference-rank'

it('binds presentation evidence to the original selected IDs through deletion and reimport', async () => {
  const db = new AppDB(crypto.randomUUID())
  const settings = parseSettings('{}')
  const signal = new AbortController().signal
  const posted: ReferenceInput[] = []
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (ev: { data: ReturnType<typeof rankReferences> }) => void
      postMessage(input: ReferenceInput) {
        posted.push(input)
        this.onmessage?.({ data: rankReferences(input) })
      }
      terminate() {}
    },
  )
  try {
    const { generation } = await library(db)
    const file = { title: '価格', body: 'AX21 500円' }
    for (const f of [file, { title: '非選択', body: 'AX21 旧価格' }])
      expect(await changeFile(db, generation, f, () => true)).toBe('saved')
    const items = (await library(db)).items
    const selected = items.find((x) => x.title === file.title)!
    const ids = [selected.id]
    const lookup = (selection: string[]) => presentationDocuments(db, selection, 'AX21', signal, () => settings)
    for (const invalid of [
      [],
      [selected.id, selected.id],
      [selected.id, 'missing'],
      [selected.id, ...Array.from('abcde')],
    ])
      expect(await lookup(invalid)).toBeUndefined()
    expect(posted).toHaveLength(0)
    const result = await lookup(ids)
    if (!result || result === 'credential') throw new Error()
    expect(posted[0]?.files).toEqual([file])
    ids[0] = items.find((x) => x.id !== selected.id)!.id
    expect(await result.valid()).toBe(true)
    expect(await changeFile(db, generation, selected, () => true)).toBe('saved')
    expect(await changeFile(db, generation, file, () => true)).toBe('saved')
    expect(await result.valid()).toBe(false)
  } finally {
    vi.unstubAllGlobals()
    await db.delete()
  }
})
