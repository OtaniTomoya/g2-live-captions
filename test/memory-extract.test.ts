import 'fake-indexeddb/auto'
import { expect, it } from 'vitest'
import { extractMemory } from '../src/memory-extract'
import { entry } from '../src/memory-merge'

function parseMemory(source: string, format: 'csv' | 'md') {
  return extractMemory(source, format).map((r) => entry(...r))
}
it('reads the five kinds and task metadata without evaluating formulas', () => {
  const entries = parseMemory(
    '\ufeff種類,名前,内容,分類,急ぎ,期限,完了\r\n人物,佐藤,"営業,東\r\n西",,,,\r\nやること,送付,,仕事,はい,2028-02-29,1\r\n出来事,会議,,,,,\r\n場所,駅,,,,,\r\nアイデア,=1+2,,,,,',
    'csv',
  )
  expect(entries).toHaveLength(5)
  expect(entries[0]).toMatchObject({ body: '営業,東\n西' })
  expect(entries[1]).toEqual({
    kind: 'やること',
    title: '送付',
    category: '仕事',
    urgent: true,
    due: '2028-02-29',
    done: true,
  })
  expect(entries[4]?.title).toBe('=1+2')
})
it('preserves list continuations and checkboxes', () => {
  expect(
    parseMemory('# People\n- **佐藤**：営業\n  海外\n## Tasks\n- [x] 送付\n- [ ] 返信\n## 場所\n- 東口：集合', 'md'),
  ).toMatchObject([
    { title: '佐藤', body: '営業\n海外' },
    { done: true },
    { done: false },
    { kind: '場所', body: '集合' },
  ])
})
it.each([
  'kind,title,name\npeople,abc,def',
  '種類,名前,extra\n人物,A,XX',
  '種類,名前\n人物,A,B',
  'kind,title,due\ntask,提出,2027-02-29',
  'kind,title,done\nplace,駅,1',
  'kind,title,urgent\ntask,提出,xx',
  'kind,title,body\ntask,提出,本文',
  'kind,title\npeople,"壊れ',
  'kind,title\nunknown,test',
])('rejects invalid CSV %s', (s) => expect(() => parseMemory(s, 'csv')).toThrow())
it.each([
  '## 不明\n- 項目',
  '- 項目',
  '# People\n- [x] A',
  '# People\n- 項目\n  - 入れ子',
  '# Ideas\n説明',
  '# Tasks\n- 送付\n\n[ref]: https://example.invalid',
])('rejects unsupported Markdown %s', (s) => expect(() => parseMemory(s, 'md')).toThrow())
it.each(['csv', 'md'] as const)('accepts exactly 500 records in %s', (format) => {
  const head = format === 'csv' ? 'kind,title\n' : '# Events\n'
  const row = format === 'csv' ? 'event,出来事\n' : '- 出来事\n'
  expect(parseMemory(head + row.repeat(500), format)).toHaveLength(500)
  expect(() => parseMemory(head + row.repeat(501), format)).toThrow('limit')
})
it('allows blank lines between checked and open tasks', () => {
  expect(parseMemory('# Tasks\n- [ ] 送付\n\n- [X] 返信', 'md')).toMatchObject([
    { title: '送付', done: false },
    { title: '返信', done: true },
  ])
})
it('does not drop multi-line task descriptions', () => {
  expect(() => parseMemory('# Tasks\n- [ ] 送付\n  追加の指示', 'md')).toThrow('task')
})
