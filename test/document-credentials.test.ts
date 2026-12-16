import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { parseSettings } from '../src/config'
import { lookupReferences } from '../src/cues/references'
import { AppDB } from '../src/db'
import { BUILTIN_MODES } from '../src/modes'
import { type ReferenceInput, rankReferences } from '../src/reference-rank'

it.each(['xlsx', 'csv', 'plain', 'outside', 'safe', 'initial', 'current', 'title', 'similar', 'slash', 'clipped'])(
  '§58 checks %s for stored credentials before preparing evidence',
  async (kind) => {
    const db = new AppDB(crypto.randomUUID())
    const mode = { ...BUILTIN_MODES[0]!, useReferences: true }
    const s = parseSettings('{}')
    const key = kind === 'slash' ? 'synthetic\\example' : 'synthetic"example'
    const settings = {
      ...s,
      search: {
        ...s.search,
        tavily: { ...s.search.tavily, apiKey: key, keyOrigin: new URL(s.search.tavily.baseUrl).origin },
      },
    }
    const saved = parseSettings(JSON.stringify(settings))
    expect(saved.search.tavily.apiKey).toBe(key)
    const body =
      kind === 'clipped'
        ? 'AX21 ' + '文'.repeat(470) + JSON.stringify(key)
        : kind === 'similar'
          ? 'AX21 ' + JSON.stringify(key + '1').replace('example', 'sample')
          : kind === 'title'
            ? 'AX21'
            : ['initial', 'current', 'slash', 'xlsx'].includes(kind)
              ? 'シート\t"見積"\nA1\t文字\t' + JSON.stringify('AX21 ' + key)
              : kind === 'csv'
                ? 'AX21,"' + key.replaceAll('"', '""') + '"'
                : 'AX21 ' + (kind === 'safe' ? 'なし' : (kind === 'outside' ? '文'.repeat(600) : '') + key)
    if (kind === 'clipped')
      expect(rankReferences({ query: 'AX21', files: [{ title: '価格', body }] }).map((h) => h.text.slice(-4))).toEqual([
        'synt',
      ])
    vi.stubGlobal(
      'Worker',
      class {
        onmessage?: (ev: { data: ReturnType<typeof rankReferences> }) => void
        postMessage(input: ReferenceInput) {
          this.onmessage?.({ data: rankReferences(input) })
        }
        terminate() {}
      },
    )
    try {
      await db.modes.put(mode)
      await db.files.add({
        id: 'doc',
        title: kind === 'title' ? JSON.stringify(key) : '価格',
        bytes: new TextEncoder().encode(body).length,
        createdAt: 1,
      })
      await db.fileBodies.add({ id: 'doc', body, ...(kind === 'xlsx' && { kind: 'xlsx' as const }) })
      await db.modeFiles.add({ modeId: mode.id, fileId: 'doc' })
      let visits = 0
      const result = await lookupReferences(db, mode, 'AX21', new AbortController().signal, 'typed', () => {
        visits++
        return (kind === 'initial' && visits > 1) || (kind === 'current' && visits === 1) ? s : saved
      })
      if (kind === 'safe' || kind === 'similar') expect(result).toMatchObject({ hits: [{ title: '価格' }] })
      else expect(result).toBe('credential')
    } finally {
      vi.unstubAllGlobals()
      await db.delete()
    }
  },
)
