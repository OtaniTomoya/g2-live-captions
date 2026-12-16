import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppDB, deleteAllData } from '../src/db'
import { readScript, scriptSections, scriptSnapshot, writeScript } from '../src/script'
import { TaskExpired } from '../src/tasks'

let db: AppDB
beforeEach(() => {
  db = new AppDB(crypto.randomUUID())
})
afterEach(async () => {
  await db.delete()
})
const active = () => true

it('retains 60,000 Unicode code points without truncation and refuses invalid replacements', async () => {
  const body = '𠮷'.repeat(60000)
  const empty = await scriptSnapshot(db)
  expect(await writeScript(db, empty, body, active)).toBe('saved')
  const saved = await scriptSnapshot(db)
  expect(saved.body).toBe(body)
  for (const invalid of [body + '字', '\u200b', '  ', 'abc\u202e', 'a\0b', 'broken\ud800']) {
    expect(await writeScript(db, saved, invalid, active)).toBe('invalid')
  }
  expect(await scriptSnapshot(db)).toEqual(saved)
})
it('orders competing writers and refuses stale edits even after deletion', async () => {
  const other = new AppDB(db.name)
  try {
    const initial = await scriptSnapshot(db)
    const results = await Promise.all([
      writeScript(db, initial, '初稿', active),
      writeScript(other, initial, '別案', active),
    ])
    expect(results.sort()).toEqual(['changed', 'saved'])
    const saved = await scriptSnapshot(db)
    let calls = 0
    await expect(writeScript(db, saved, '離脱', () => ++calls === 1)).rejects.toThrow(TaskExpired)
    expect(await scriptSnapshot(other)).toEqual(saved)
    expect(await writeScript(other, saved, null, active)).toBe('saved')
    expect((await scriptSnapshot(db)).body).toBeUndefined()
    for (const stale of [initial, saved]) expect(await writeScript(db, stale, '遅着', active)).toBe('changed')
    const removed = await scriptSnapshot(db)
    await db.deletion.put({ scope: 'all', id: 'retry' })
    expect(await writeScript(db, removed, '保留中', active)).toBe('changed')
    await deleteAllData(other, [], 'retry')
    for (const stale of [initial, saved, removed]) expect(await writeScript(db, stale, '遅着', active)).toBe('changed')
    expect(await writeScript(db, await scriptSnapshot(db), '再開', active)).toBe('saved')
    await deleteAllData(other)
    expect((await scriptSnapshot(db)).body).toBeUndefined()
  } finally {
    other.close()
  }
})
it('keeps heading positions in the saved script and ignores quoted headings and code', async () => {
  const source = '𠮷\r\n# 序\r\n~~~\r\n# 例文\r\n~~~\r\n> # 引用\r\n\r\n## 序\r\n末尾'
  const text = source.replaceAll('\r\n', '\n')
  expect(await writeScript(db, await scriptSnapshot(db), source, active)).toBe('saved')
  expect((await scriptSnapshot(db)).body).toBe(text)
  expect(scriptSections(text).map((h) => h.offset)).toEqual([text.indexOf('# 序'), text.indexOf('## 序')])
})
it('restricts the picker even when the OS ignores accept and preserves UTF-8', async () => {
  const signal = new AbortController().signal
  for (const extension of ['.MD', '.txt', '.markdown']) {
    expect(await readScript(new File(['# 第一部\nمرحبا'], 'draft' + extension), signal)).toBe('# 第一部\nمرحبا')
  }
  for (const extension of ['.csv', '.xlsx', '.doc', '.pdf.exe']) {
    await expect(readScript(new File(['本文'], 'draft' + extension), signal)).rejects.toThrow()
  }
  await expect(readScript(new File([new Uint8Array([255])], 'draft.txt'), signal)).rejects.toThrow()
  await expect(readScript(new File(['本文'], 'draft.txt'), AbortSignal.abort())).rejects.toThrow()
})
it('does not misread a Setext heading starting with a hashtag as ATX', () => {
  const body = '#タグ\n===\n本文\n\n####### 長い\n---\n\n# 章\n本文\n######\t続き'
  expect(scriptSections(body).map((h) => h.offset)).toEqual([body.indexOf('# 章'), body.indexOf('######\t')])
})

it('§105 paginates a full script in the worker, suppressing links with readable text on both sides', async () => {
  const postMessage = vi.fn()
  vi.stubGlobal('self', { postMessage })
  try {
    await import('../src/script-worker')
    const data =
      '冒頭 example.com𠮷続きは明日です。 Node.js/Deno https://example.invalid/資料?ref=internal 次へ example.invalid/test/資料 ' +
      '字'.repeat(59900)
    self.onmessage!(new MessageEvent('message', { data }))
    const pages = postMessage.mock.calls[0]![0] as string[]
    const { fits } = await import('../src/glasses/text')
    const { PAGE_LINES, pagedLayout, roleInnerWidth } = await import('../src/glasses/layout')
    const width = roleInnerWidth(pagedLayout('reader'), 'main')
    expect(pages.join('').replace(/\s/g, '')).toBe(
      '冒頭example.com?続きは明日です。Node.js/Deno次へ' + '字'.repeat(59900),
    )
    expect(
      pages.every(
        (p) => p.length <= 900 && p.split('\n').length <= PAGE_LINES && p.split('\n').every((l) => fits(l, width)),
      ),
    ).toBe(true)
  } finally {
    vi.unstubAllGlobals()
  }
})
