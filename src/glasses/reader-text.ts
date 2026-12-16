import { PAGE_LINES, pagedLayout, roleInnerWidth } from './layout'
import { READER as R } from './strings'
import { readerBody, wrapLines } from './text'

const width = roleInnerWidth(pagedLayout('reader'), 'main')
export function readerText(s: string) {
  return readerBody(s) || R.omitted
}
export function readerPages(s: string) {
  const pages: string[] = []
  let current: string[] = []
  for (const row of wrapLines(readerText(s).replace(/\n\s*\n/g, '\n'), width)) {
    if (current.length === PAGE_LINES || [...current, row].join('\n').length > 900) {
      pages.push(current.join('\n'))
      current = []
    }
    current.push(row)
  }
  pages.push(current.join('\n'))
  return pages
}
