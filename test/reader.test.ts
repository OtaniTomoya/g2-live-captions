import { describe, expect, it } from 'vitest'
import { pagedLayout, rebuildContents } from '../src/glasses/layout'
import { fits } from '../src/glasses/text'
import { readerItems, readerPages } from '../src/lifecycle/reader'
import { styles, templates } from '../src/recap'
import { session } from './helpers/lifecycle'

describe('saved reading pages', () => {
  it.each([
    '!'.repeat(2000),
    '字'.repeat(2000),
    '😀'.repeat(1000),
    'か\u3099'.repeat(1000),
    '1. 価格は200円\n2. 数量は50個',
  ])('preserves numbered and long speech %#', (s) => {
    const pages = readerPages(s)
    expect(pages.join('').replaceAll('\n', '')).toBe(s.normalize('NFC').replaceAll('\n', ''))
    for (const main of pages) {
      expect(main.length).toBeLessThanOrEqual(900)
      expect(main.split('\n').length).toBeLessThanOrEqual(7)
      expect(main.split('\n').every((l) => fits(l, 568))).toBe(true)
      expect(rebuildContents(pagedLayout('reader'), { main, footer: '文字起こし 1/15' }).main).toBe(main)
    }
  })
  it('does not display links', () => expect(readerPages('https://example.org')).toEqual(['リンクなどを省略しました']))
  it('separates parts, indicates uncertainty, attribution, gaps and old AI', () => {
    const d: Parameters<typeof readerItems>[0] = {
      session: {
        ...session('s'),
        participants: [{ id: 'p', name: '甲' }],
        gaps: [{ from: 2, to: 3 }],
        transcriptRevision: 1,
      },
      tasks: [],
      segments: [{ sessionId: 's', at: 4, text: '前', editedText: '後', participantId: 'p', speaker: 'unknown' }],
      cues: [{ sessionId: 's', at: 2, kind: 'cue', label: '回答', text: '本文', trigger: '質問', quiet: true }],
      minutes: [
        { sessionId: 's', at: 2, kind: 'todo', text: '送る', answer: '', status: 'done' },
        { sessionId: 's', at: 2, kind: 'qa', text: '日程', answer: '' },
      ],
      recap: {
        sessionId: 's',
        generation: 'g',
        revision: 1,
        at: 5,
        template: templates[0]!,
        style: styles[0]!,
        count: 1,
        points: [
          { kind: 'key', text: '音声', sources: [] },
          { kind: 'uncertain', text: '未定', sources: [] },
          { kind: 'action', text: '相談', sources: [] },
        ],
      },
    }
    expect(readerItems(d, 0)).toContain('未確認　未定')
    expect(readerItems(d, 1)).toEqual(['要点　音声', '（編集前）日程\n（未回答）'])
    expect(readerItems(d, 2)).toEqual(['行動の候補　相談', '（編集前）完了済み　送る'])
    expect(readerItems(d, 3)).toEqual(['（編集前）回答　本文\n「質問」'])
    expect(readerItems(d, 4)).toEqual([
      expect.stringContaining('録音が途切れ'),
      expect.stringContaining('話者1・甲\n後'),
    ])
  })
})
