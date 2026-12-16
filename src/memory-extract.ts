import { parse } from 'csv-parse/browser/esm/sync'
import { marked } from 'marked'
import { textProblem } from './file-text'
import type { Item } from './memory-merge'
export type Row = [Item['kind'], string, string, string?, string?, string?, string?]
const kinds = new Map<string, Item['kind']>([
  ['人物', '人物'],
  ['people', '人物'],
  ['person', '人物'],
  ['やること', 'やること'],
  ['タスク', 'やること'],
  ['tasks', 'やること'],
  ['task', 'やること'],
  ['出来事', '出来事'],
  ['イベント', '出来事'],
  ['events', '出来事'],
  ['event', '出来事'],
  ['場所', '場所'],
  ['places', '場所'],
  ['place', '場所'],
  ['アイデア', 'アイデア'],
  ['ideas', 'アイデア'],
  ['idea', 'アイデア'],
])
const columns = new Map<string, string>([
  ['種類', 'kind'],
  ['kind', 'kind'],
  ['type', 'kind'],
  ['名前', 'title'],
  ['タイトル', 'title'],
  ['title', 'title'],
  ['name', 'title'],
  ['内容', 'body'],
  ['body', 'body'],
  ['分類', 'category'],
  ['category', 'category'],
  ['期限', 'due'],
  ['due', 'due'],
  ['急ぎ', 'urgent'],
  ['urgent', 'urgent'],
  ['完了', 'done'],
  ['done', 'done'],
])
const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase()
export function extractMemory(source: string, format: 'csv' | 'md') {
  if (textProblem(source)) throw Error('text')
  const output: Row[] = []
  const add = (...item: Row) => {
    if (output.length >= 500) throw Error('limit')
    output.push(item)
  }
  if (format === 'csv') {
    let rows: string[][]
    try {
      rows = parse(source, { bom: true, skip_empty_lines: true, to: 502, max_record_size: 20000 })
    } catch {
      throw Error('csv')
    }
    const keys = rows.shift()?.map((k) => columns.get(normalize(k))) ?? []
    if (
      !keys.includes('kind') ||
      !keys.includes('title') ||
      keys.includes(undefined) ||
      new Set(keys).size !== keys.length
    )
      throw Error('header')
    for (const row of rows) {
      const value = (name: string) => row[keys.indexOf(name)]?.trim() ?? ''
      const kind = kinds.get(normalize(value('kind')))
      if (!kind) throw Error('kind')
      add(kind, value('title'), value('body'), value('category'), value('due'), value('urgent'), value('done'))
    }
  } else {
    let kind: Item['kind'] | undefined
    for (const token of marked.lexer(source.replace(/^\uFEFF/u, ''))) {
      if (token.type === 'space') continue
      if (token.type === 'heading') {
        kind = kinds.get(normalize(token.text))
        if (!kind) throw Error('kind')
        continue
      }
      if (!kind || token.type !== 'list') throw Error('markdown')
      for (const item of token.items) {
        if (item.tokens.some((t: { type: string }) => t.type === 'list') || (item.task && kind !== 'やること'))
          throw Error('markdown')
        if (kind === 'やること') {
          add(kind, item.text.trim(), '', '', '', '', item.checked ? '1' : '0')
          continue
        }
        const split = item.text.search(/：|:\s|\n/u)
        const title = (split < 0 ? item.text : item.text.slice(0, split)).trim().replace(/^\*\*(.+)\*\*$/u, '$1')
        add(kind, title, split < 0 ? '' : item.text.slice(split + 1).trim())
      }
    }
  }
  if (!output.length) throw Error('empty')
  return output
}
