import { expect, it } from 'vitest'
import { libraryRank } from '../src/library-rank'

it.each(['same', 'unique'])('compares correction ranking %s', (mode) => {
  const find = (body: string) => {
    const rank = libraryRank('青葉の納期は？')
    rank.scan(1, '資料', body)
    let room = 4320
    return rank
      .result()
      .passages.filter((p) => {
        if (p.text.length > room) return false
        room -= p.text.length
        return true
      })
      .slice(0, 12)
  }
  for (const before of [0, 2, 5]) {
    let all = 0,
      kept = 0
    for (const label of ['訂正', '更新', '変更', '正誤表']) {
      for (const subject of ['上記は', '納品日は', '青葉の納期は']) {
        for (const decoy of ['更新', '訂正']) {
          for (let offset = 0; offset < 360; offset += 30) {
            const old = ('青葉の納期は木曜。' + '資料の本文です。'.repeat(90)).repeat(7)
            const noise = '資料の本文です。'.repeat(90) + '# ' + decoy + '\n無関係'
            const noises = Array.from({ length: 5 }, (_, i) => noise + (mode === 'unique' ? i : ''))
            const body =
              old +
              noises.slice(0, before).join('') +
              '文'.repeat(offset) +
              '# ' +
              label +
              '\n' +
              subject +
              '金曜。' +
              noises.slice(before).join('')
            const result = find(body)
            expect(result.reduce((total, r) => total + r.text.length, 0)).toBeLessThanOrEqual(4320)
            for (const entry of result)
              expect(body.slice(entry.position - 1, entry.position - 1 + entry.text.length)).toBe(entry.text)
            all++
            if (result.some((s) => s.text.includes('金曜'))) kept++
            expect(result.length).toBeLessThanOrEqual(12)
          }
        }
      }
    }

    expect(kept).toBe(all)
  }
})
it('preserves distinct files and a late correction after excessive updates', () => {
  const rank = libraryRank('青葉の納期は？')
  const body = '青葉の納期は木曜。' + ('更新：' + '文'.repeat(400)).repeat(100) + '訂正：金曜です。'
  rank.scan(1, '会議', body)
  rank.scan(2, '会議', body)
  const { passages, omitted } = rank.result()
  expect(omitted).toBe(true)
  expect(passages.slice(0, 2).map((p) => p.ordinal)).toEqual([1, 2])
  expect(passages.slice(2, 4).every((p) => p.text.includes('金曜'))).toBe(true)
})
it('bounds dense corrections while retaining the last one', () => {
  const rank = libraryRank('青葉')
  const body = '青葉の納期は木曜。' + '更新'.repeat(160000) + '訂正：金曜日です。'
  rank.scan(1, '会議', body)
  expect(rank.result().passages.some((p) => p.text.includes('金曜日'))).toBe(true)
})
it('keeps identically phrased sections at distinct offsets, but not nested copies', () => {
  const rank = libraryRank('青葉')
  const body = '📂青葉の納期を訂正。' + '文'.repeat(1200) + '📂青葉の納期を訂正。'
  rank.scan(1, '資料', body)
  const { passages } = rank.result()
  const source = Array.from(body)
  for (const p of passages) {
    const n = Array.from(p.text).length
    expect(source.slice(p.position - 1, p.position - 1 + n).join('')).toBe(p.text)
  }
  expect(passages.filter((p) => p.position === 1)).toHaveLength(1)
  expect(passages.some((p) => p.position > 600)).toBe(true)
})
it('displaces a full set of weak matches with a later exact match', () => {
  const rank = libraryRank('青葉の納期')
  const body = ('青葉' + '旧'.repeat(400)).repeat(300) + '青葉の納期は金曜'
  rank.scan(1, '原稿', body)
  expect(rank.result().passages[0]?.text).toContain('金曜')
  expect(rank.result().omitted).toBe(true)
})
it.each([1, 10, 100, 400])('keeps the first and last equally strong hit among %i repeats', (n) => {
  const rank = libraryRank('青葉の納期')
  const body =
    '青葉の納期は木曜。' +
    ('文'.repeat(500) + '青葉の納期は未定。').repeat(n) +
    '文'.repeat(600) +
    '青葉の納期は金曜に決まりました。'
  rank.scan(1, '記録', body)
  const text = rank
    .result()
    .passages.slice(0, 2)
    .map((p) => p.text)
    .join('')
  expect(text).toContain('木曜')
  expect(text).toContain('金曜')
})
