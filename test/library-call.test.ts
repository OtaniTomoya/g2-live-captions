import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { parseSettings } from '../src/config'
import { AppDB, usageOn } from '../src/db'
import { askLibrary } from '../src/library-call'

it.each([
  'ok',
  'before',
  'during',
  'after',
  'cancel',
  'changed',
  'wrong',
  'empty',
  'credential',
  'cap',
  'encoded',
  'escaped',
  'sensitive',
  'forged',
  'queryKey',
  'inputMismatch',
])('checks dispatch and publication %s', async (mode) => {
  const db = new AppDB(crypto.randomUUID())
  const file = { id: 'stored-id', title: '資料', bytes: 20, createdAt: 2 }
  const body = '前書き📄\r\n青葉の納期は木曜。'
  const lifetime = new AbortController()
  const settings = parseSettings('{}')
  const dummy = 'example"fixture'
  const search = { ...settings.search, tavily: { ...settings.search.tavily, apiKey: dummy } }
  let valid = true
  const complete = vi.fn(async (call) => {
    expect(call.user).not.toContain(file.id)
    const verify = call.schema.name === 'verify_documents'
    if (mode === 'during' || (mode === 'after' && verify)) await db.files.delete(file.id)
    if (mode === 'cancel') lifetime.abort()
    if (mode === 'changed') valid = false
    if (verify) return '{"verdicts":[{"point":1,"result":"supported"}]}'
    if (['encoded', 'escaped', 'sensitive'].includes(mode)) {
      const text = mode === 'encoded' ? dummy : mode === 'escaped' ? JSON.stringify(dummy) : 'z'.repeat(40)
      const encoded = JSON.stringify({ points: [{ kind: 'key', text, sources: [{ turn: 1, quote: '木曜' }] }] })
        .replaceAll('e', String.raw`\u0065`)
        .replaceAll('z', String.raw`\u007a`)
      expect(JSON.parse(encoded).points[0].text).toBe(text)
      return encoded
    }
    if (mode === 'empty') return '{"points":[]}'
    return JSON.stringify({
      points: [
        { kind: 'key', text: '木曜日です。', sources: [{ turn: 1, quote: mode === 'wrong' ? '金曜' : '木曜' }] },
      ],
    })
  })
  try {
    await db.files.add(file)
    await db.fileBodies.add({ id: file.id, body: body + (mode === 'credential' ? ' ' + 'a'.repeat(40) : '') })
    if (mode === 'before') await db.files.delete(file.id)
    const request = {
      question: mode === 'queryKey' ? dummy : '青葉の納期は？',
      settings: {
        ...settings,
        search,
        display: { ...settings.display, showSupport: true },
        caps: { ...settings.caps, dailyCalls: mode === 'cap' ? 1 : 10 },
      },
      files: [file],
      passages: [
        {
          ordinal: 1,
          revision: false,
          position: mode === 'inputMismatch' ? 2 : 1,
          text: mode === 'forged' ? '偽の木曜' : body,
        },
      ],
    }
    const answer = askLibrary(
      request,
      db,
      { preflight: () => null, stream: vi.fn(), complete },
      () => 100,
      () => valid,
      lifetime.signal,
    )
    if (mode === 'ok')
      expect(await answer).toMatchObject([{ text: '木曜日です。', sources: [{ first: '2行目', quote: '木曜' }] }])
    else if (mode === 'empty') expect(await answer).toEqual([])
    else if (['encoded', 'escaped', 'sensitive', 'queryKey'].includes(mode))
      await expect(answer).rejects.toThrow('credential')
    else await expect(answer).rejects.toThrow()
    const count = ['ok', 'after'].includes(mode)
      ? 2
      : ['cap', 'before', 'credential', 'forged', 'queryKey', 'inputMismatch'].includes(mode)
        ? 0
        : 1
    expect(complete).toHaveBeenCalledTimes(count)
    expect((await usageOn(db, 100)).llmCalls).toBe(count)
  } finally {
    await db.delete()
  }
})
