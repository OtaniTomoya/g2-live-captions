import { Marked, type MarkedToken, type Token, type Tokens } from 'marked'
import { containsCredential, type Settings } from './config'

type Tag =
  | 'p'
  | 'span'
  | 'strong'
  | 'em'
  | 'del'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'hr'
  | 'br'
  | 'ol'
  | 'ul'
  | 'li'
  | 'blockquote'
  | 'code'
  | 'pre'
  | 'div'
  | 'table'
  | 'thead'
  | 'tbody'
  | 'tr'
  | 'th'
  | 'td'
export type Part = string | { tag: Tag; children: Part[]; start?: number }
const parser = new Marked()
const element = (tag: Tag, children: Part[] = []): Part => ({ tag, children })

// Only text and fixed elements cross into the view. Never hand HTML to a browser parser.
function parse(source: string, lens = false) {
  const lines = source.split(/\r\n?|\n/)
  // Bound padding of sparse GFM tables and pathological nesting before lexing.
  if (
    source.length > 16000 ||
    lines.length > 512 ||
    lines.some((l) => (l.match(/\|/g)?.length ?? 0) > 64) ||
    (source.match(/[>*_~[\]`]/g)?.length ?? 0) > 1500
  )
    throw new Error()
  let remaining = 2000
  let cells = 256
  const walk = (tokens: Token[], depth = 0): Part[] => {
    remaining -= tokens.length
    if (depth > 20 || remaining < 0) throw new Error()
    const sub = (children: Token[]) => walk(children, depth + 1)
    return tokens.map((token): Part => {
      // Private lexer with no extensions.
      const t = token as MarkedToken
      switch (t.type) {
        case 'space':
        case 'def':
          return ''
        case 'br':
        case 'hr':
          return element(t.type)
        case 'html':
          if (lens) throw new Error()
          return t.raw
        case 'escape':
          return t.text
        case 'text':
          return t.tokens ? element('span', sub(t.tokens)) : t.text
        case 'codespan':
          return element('code', [t.text])
        case 'code':
          return element('pre', [element('code', [t.text])])
        case 'checkbox':
          return t.checked ? '☑ ' : '☐ '
        case 'link':
        case 'image':
          if (lens) return ' '
          return element(
            'span',
            t.text.trim() ? sub(t.tokens) : [t.type === 'link' ? '（リンクの説明なし）' : '（画像の説明なし）'],
          )
        case 'strong':
        case 'em':
        case 'del':
        case 'blockquote':
          return element(t.type, sub(t.tokens))
        case 'heading':
          return element(t.depth === 1 ? 'h3' : t.depth === 2 ? 'h4' : t.depth === 3 ? 'h5' : 'h6', sub(t.tokens))
        case 'paragraph':
          return element('p', sub(t.tokens))
        case 'list':
          return t.ordered ? { tag: 'ol', start: Number(t.start), children: sub(t.items) } : element('ul', sub(t.items))
        case 'list_item':
          return element('li', sub(t.tokens))
        case 'table': {
          cells -= t.header.length * (1 + t.rows.length)
          if (cells < 0) throw new Error()
          const row = (r: Tokens.TableCell[]) =>
            element(
              'tr',
              r.map((c) => element(c.header ? 'th' : 'td', sub(c.tokens))),
            )
          return element('div', [
            element('table', [element('thead', [row(t.header)]), element('tbody', t.rows.map(row))]),
          ])
        }
      }
      throw new Error()
    })
  }
  return walk(parser.lexer(source))
}
function plain(parts: Part[], omitCode = false): string {
  return parts
    .map((p) => {
      if (typeof p === 'string') return p
      if (p.tag === 'hr') return '\n---\n'
      if (omitCode && (p.tag === 'pre' || p.tag === 'code')) return ' '
      const content = plain(p.children, omitCode)
      return ['span', 'strong', 'em', 'del', 'code'].includes(p.tag) ? content : `\n${content}\n`
    })
    .join('')
}
export function explanation(source: string, settings: Settings): string {
  try {
    const text = plain(parse(source, true), true).trim()
    return containsCredential(text, settings) || /[a-z][a-z0-9+.-]{0,31}:\/\//i.test(text) ? '' : text
  } catch {
    return ''
  }
}
export function answerParts(source: string, settings: Settings, allowPlain = true): Part[] | null {
  if (containsCredential(source, settings)) return null
  let parts: Part[]
  try {
    parts = parse(source)
  } catch {
    if (!allowPlain) return null
    parts = [source]
  }
  const text = plain(parts)
  if (containsCredential(text, settings) || containsCredential(text.replace(/\p{Cf}/gu, ''), settings)) return null
  return text.trim() ? parts : ['（表示できる本文がありません）']
}
