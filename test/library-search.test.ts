import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { AppDB } from '../src/db'
import { library } from '../src/files'
import { libraryRank } from '../src/library-rank'
import { findPassages, initialSelection } from '../src/library-search'

it.each(['full', 'cancel', 'missing', 'error'])('bounds local scan batches and terminates on %s', async (mode) => {
  const db = new AppDB(crypto.randomUUID())
  const signal = new AbortController()
  const terminate = vi.fn()
  const rank = libraryRank('最終版の青葉の納期は？')
  const send = vi.fn()
  vi.stubGlobal(
    'Worker',
    class {
      terminate = terminate
      onerror!: () => void
      onmessage!: (e: { data: unknown }) => void
      postMessage({ files, last }: { files: { ordinal: number; title: string; body: string }[]; last: boolean }) {
        send(files.length)
        if (mode === 'error') return this.onerror()
        for (const f of files) rank.scan(f.ordinal, f.title, f.body)
        this.onmessage({ data: last ? rank.result() : 'more' })
      }
    },
  )
  try {
    const count = mode === 'full' ? 5000 : 65
    const meta = Array.from({ length: count }, (_, i) => ({
      id: 'id' + i,
      createdAt: count - i,
      bytes: 3000,
      title: i === count - 1 ? '最終版' : '資料',
    }))
    await db.files.bulkAdd(meta)
    await db.fileBodies.bulkAdd(meta.map(({ id }) => ({ id, body: '文'.repeat(980) + '青葉の納期は木曜' })))
    if (mode === 'missing') await db.fileBodies.delete('id32')
    const { items } = await library(db)
    const work = findPassages(
      db,
      items,
      '最終版の青葉の納期は？',
      signal.signal,
      () => {
        if (mode === 'cancel') signal.abort()
      },
      () => false,
    )
    if (mode === 'full') {
      const result = await work
      expect(result.passages[0]?.ordinal).toBe(count)
      expect(result.omitted).toBe(true)
      const selected = [...initialSelection(result.passages)]
      expect(selected.length).toBeGreaterThan(0)
      expect(selected.reduce((a, b) => a + b.text.length, 0)).toBeLessThanOrEqual(4320)
      expect(send).toHaveBeenCalledTimes(Math.ceil(count / 32))
    } else {
      await expect(work).rejects.toThrow()
      expect(send).toHaveBeenCalledOnce()
    }
    expect(terminate).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
    await db.delete()
  }
})
