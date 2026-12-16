import { expect, it, vi } from 'vitest'
import { answerFromDocuments, documentEvidence } from '../src/library-proof'

const files = [1, 2, 3].map((i) => ({
  id: 'local-id' + i,
  title: '同名',
  folderId: 'local-folder',
  createdAt: 0,
  bytes: 90,
}))
const speech = documentEvidence(files, [
  { revision: false, ordinal: 3, text: '初版は木曜。', position: 1 },
  { revision: false, ordinal: 1, text: '訂正：金曜。', position: 124 },
])
it.each(['ok', 'missing', 'conflict', 'wrong', 'invisible', 'empty'])(
  'verifies only selected passages %s',
  async (mode) => {
    const calls = vi.fn(async (data: unknown, verify: boolean) => {
      expect(JSON.stringify(data)).not.toMatch(/local-id|local-folder/)
      expect((data as { speech: { ordinal: number }[] }).speech.map((s) => s.ordinal)).toEqual([3, 1])
      if (verify)
        return JSON.stringify({
          verdicts: mode === 'missing' ? [] : [{ point: 1, result: mode === 'conflict' ? 'conflict' : 'supported' }],
        })
      return JSON.stringify({
        points:
          mode === 'empty'
            ? []
            : [
                {
                  kind: 'key',
                  text: mode === 'invisible' ? '\u200b' : '金曜',
                  sources: [{ turn: mode === 'wrong' ? 1 : 2, quote: '金曜' }],
                },
              ],
      })
    })
    const result = answerFromDocuments(speech, vi.fn(), calls)
    if (mode === 'ok') expect(await result).toHaveLength(1)
    else if (mode === 'empty') expect(await result).toHaveLength(0)
    else await expect(result).rejects.toThrow()
    expect(calls).toHaveBeenCalledTimes(['wrong', 'empty', 'invisible'].includes(mode) ? 1 : 2)
  },
)
