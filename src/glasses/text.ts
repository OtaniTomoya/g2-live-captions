import romanization from 'virtual:lens-romanization'
import { getAdvW, getTextWidth, measureTextWrap } from '@evenrealities/pretext'
import { containsCredential, containsStoredKey, type Settings, type Width } from '../config'
import { CUE_BODY_LINES, cueInnerWidth, WIDTHS } from './layout'

/**
 * Text fitting for the lens (SPEC §5.2, §5.3). Pure. Every emitted line is checked against the
 * firmware metrics (`measureTextWrap(line, width).lineCount === 1`), so joining lines with `\n`
 * gives exactly that many lines on the glasses.
 */

export const ELLIPSIS = '…'

/** True when `line` renders as one line at `width` px (inner width). */
export function fits(line: string, width: number): boolean {
  if (line === '') return true
  if (width <= 0) return false
  return measureTextWrap(line, width).lineCount === 1
}

export const ZERO_WIDTH_DROP = /[\u200B-\u200D\u2060\uFEFF]|[\uFE00-\uFE0F]/gu
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what we strip
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/gu

export function romanize(text: string) {
  return text.replace(/[\u0590-\u0e5b\ufb1d-\ufdff\ufe70-\ufefc]/gu, (ch) => {
    if (ch < '\ufb1d') return romanization[ch] ?? ch
    if (!/[\p{sc=Arabic}\p{sc=Hebrew}]/u.test(ch)) return ch
    return Array.from(ch.normalize('NFKC'), (c) => romanization[c] ?? c).join('')
  })
}

/**
 * Dynamic text (captions/cues): tabs → space, CR/control/zero-width removed, and every character
 * left after §109 transliteration that the firmware font lacks (pretext advance 0) replaced by `?` (SPEC §5.3). `\n` is kept.
 */
export function sanitizeGlyphs(text: string): string {
  return displayText(text, false)
}
export function captionText(text: string) {
  return displayText(text, true)
}
function displayText(text: string, filterLinks: boolean) {
  const t = text.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(ZERO_WIDTH_DROP, '').replace(CONTROL, '')
  let out = ''
  const latin = romanize(t)
  for (const ch of filterLinks ? presentationText(latin) : latin) {
    if (ch === '\n') out += ch
    else out += getAdvW(ch.codePointAt(0) as number) > 0 ? ch : '?'
  }
  return out
}

export const DISPLAY_URL = /(?:https?:\/\/|wss?:\/\/|www\.)[^\s。、！？「」『』【】（）〈〉《》]+/gi

// Scripts can contain Unicode paths and query values. Use reader delimiters even for bare links.
const bareLink = /\b((?:[a-z0-9-]{1,63}\.)+[a-z]{2,63})\b(?::\d{1,5})?[/?#][^\s。、！？「」『』【】（）〈〉《》]*/gi
export function presentationText(text: string) {
  return text
    .normalize('NFC')
    .replace(ZERO_WIDTH_DROP, '')
    .replace(DISPLAY_URL, '')
    .replace(bareLink, (link, host: string) => (/\.js$/i.test(host) || link === host + '?' ? link : ''))
}

export function readerBody(text: string) {
  return sanitizeGlyphs(text.normalize('NFC')).replace(DISPLAY_URL, '').trim()
}

// Removing unsupported characters can join fragments into a credential. Check before wrapping.
export function unsafeTranscript(text: string, settings: Settings) {
  const unsafe = (s: string) =>
    containsCredential(s, settings) || containsStoredKey(s.replace(/[\s\p{Cf}\p{Variation_Selector}]/gu, ''), settings)
  if (unsafe(text)) return true
  const visible = readerBody(text)
  return visible !== text && unsafe(visible)
}

/** Removes markdown markers and URLs so the lens shows plain essentials (SPEC §5.3). */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(DISPLAY_URL, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1$2')
    .replace(/^ {0,3}#{1,6}\s+/gm, '')
    .replace(/^ {0,3}>\s?/gm, '')
    .replace(/^ {0,3}(?:[-*+]|\d{1,3}[.)])\s+/gm, '')
    .replace(/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '')
    .replace(/\|/g, ' ')
    .replace(/[ 　]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Keep Japanese prose attached to ASCII links. Only treat bare hosts as links
 * when they are supplied sources or include a path (Node.js is also a name). */
export function webAnswerText(text: string, sources: readonly { url: string }[], streaming = false) {
  // An unfinished ASCII token may still grow into a host or path.
  const complete = streaming ? text.replace(/(^|[^\x21-\x7e])[\x21-\x7e]+$/, '$1') : text
  const plain = complete.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  return stripMarkdown(withoutWebLinks(plain, sources))
}
export function withoutWebLinks(plain: string, sources: readonly { url: string }[]) {
  const hosts = new Set(sources.map((s) => new URL(s.url).hostname.replace(/^www\./, '')))
  return plain.replace(
    /(?:https?:\/\/|wss?:\/\/|www\.)(?:[\x21-\x7e]+|[^\s。、！？「」『』【】（）〈〉《》]*)|\b((?:[a-z0-9-]{1,63}\.)+[a-z]{2,63})\b(?::\d{1,5})?(?:[/?#][\x21-\x7e]*)?/gi,
    (link, host: string | undefined) => {
      if (!host || hosts.has(host.toLowerCase())) return ''
      const suffix = link.slice(host.length)
      if (!suffix || suffix === '?' || /\.js$/i.test(host)) return link
      return ''
    },
  )
}

/** Cue / quick-action text for the lens: markdown out, glyphs safe. */
export function prepareCueText(text: string): string {
  return captionText(stripMarkdown(text))
}

/** Trigger words for the lens: same pipeline as the cue body (URLs out), one line. */
export function prepareTrigger(text: string): string {
  return prepareCueText(text).replace(/\s+/g, ' ').trim()
}

const CJK = /[ᄀ-ᇿ⺀-⿿　-〿぀-ヿ㄀-ㇿ㐀-䶿一-鿿ꥠ-꥿가-힯豈-﫿︰-﹏＀-￯]|[\u{20000}-\u{3FFFF}]/u
/** Characters a Japanese line should not start with (simple kinsoku). */
const NO_START = new Set(
  Array.from('、。，．・：；？！ー…‥」』）］｝〉》】〕’”ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ々'),
)

type Token = { readonly t: string; readonly kind: 'space' | 'word' | 'cjk' }

function tokenize(para: string): Token[] {
  const out: Token[] = []
  let word = ''
  const flush = (): void => {
    if (word !== '') out.push({ t: word, kind: 'word' })
    word = ''
  }
  for (const ch of para) {
    if (ch === ' ' || ch === '　') {
      flush()
      out.push({ t: ch, kind: 'space' })
    } else if (CJK.test(ch)) {
      flush()
      out.push({ t: ch, kind: 'cjk' })
    } else {
      word += ch
    }
  }
  flush()
  return out
}

/** Hard-breaks one token that does not fit a line on its own. Returns full lines + remainder. */
function hardBreak(tok: string, width: number): { lines: string[]; rest: string } {
  const lines: string[] = []
  let cur = ''
  for (const ch of tok) {
    if (fits(cur + ch, width)) cur += ch
    else {
      if (cur !== '') lines.push(cur)
      cur = fits(ch, width) ? ch : '?'
    }
  }
  return { lines, rest: cur }
}

function wrapParagraph(para: string, width: number): string[] {
  const lines: string[] = []
  let cur = ''
  let space = ''
  for (const tok of tokenize(para)) {
    if (tok.kind === 'space') {
      // Collapse runs; drop spaces at a line start. Ideographic space is kept as written.
      if (cur !== '') space = space === '' ? tok.t : space
      continue
    }
    const cand = cur + space + tok.t
    if (fits(cand, width)) {
      cur = cand
      space = ''
      continue
    }
    space = ''
    if (cur === '') {
      const hb = hardBreak(tok.t, width)
      lines.push(...hb.lines)
      cur = hb.rest
      continue
    }
    // Kinsoku: a closing mark must not start a line; carry the previous CJK char down with it.
    if (tok.kind === 'cjk' && NO_START.has(tok.t)) {
      const cps = Array.from(cur)
      const last = cps[cps.length - 1] as string
      if (cps.length > 1 && CJK.test(last) && !NO_START.has(last) && fits(last + tok.t, width)) {
        lines.push(cps.slice(0, -1).join('').trimEnd())
        cur = last + tok.t
        continue
      }
    }
    lines.push(cur.trimEnd())
    if (fits(tok.t, width)) cur = tok.t
    else {
      const hb = hardBreak(tok.t, width)
      lines.push(...hb.lines)
      cur = hb.rest
    }
  }
  if (cur !== '' || lines.length === 0) lines.push(cur.trimEnd())
  return lines
}

/**
 * Own line breaker (SPEC §3 "glasses rendering"): explicit `\n` kept, Latin breaks at spaces,
 * CJK anywhere (with simple kinsoku), hard break otherwise. Empty text → no lines. A blank line
 * inside the text stays a blank line; trailing newlines are dropped.
 */
export function wrapLines(text: string, width: number): string[] {
  const t = text.replace(/\s+$/u, '')
  if (t === '') return []
  return t.split('\n').flatMap((p) => wrapParagraph(p, width))
}

/** Longest code-point prefix of `text` followed by `…` that fits one line; '' if not even `…`. */
export function ellipsize(text: string, width: number): string {
  const cps = Array.from(text.replace(/\n+/g, ' '))
  let lo = 0
  let hi = cps.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (fits(cps.slice(0, mid).join('').trimEnd() + ELLIPSIS, width)) lo = mid
    else hi = mid - 1
  }
  const cand = cps.slice(0, lo).join('').trimEnd() + ELLIPSIS
  return fits(cand, width) ? cand : ''
}

/** One line: the text if it fits, else cut with `…`. */
export function fitLine(text: string, width: number): string {
  const one = text.replace(/\n+/g, ' ')
  return fits(one, width) ? one : ellipsize(one, width)
}

/** Head-first: at most `max` lines; when cut, the last kept line ends with `…`. */
export function headLines(lines: readonly string[], max: number, width: number): string[] {
  if (lines.length <= max) return [...lines]
  if (max <= 0) return []
  const kept = lines.slice(0, max)
  kept[max - 1] = ellipsize(kept[max - 1] ?? '', width)
  return kept
}

/** Splits lines into pages of `perPage` (head first). At least one (possibly empty) page. */
export function paginate(lines: readonly string[], perPage: number): string[][] {
  if (lines.length === 0) return [[]]
  const pages: string[][] = []
  for (let i = 0; i < lines.length; i += perPage) pages.push(lines.slice(i, i + perPage))
  return pages
}

/** Page marker `n/m` (1-based). */
export function pageMarker(page: number, pages: number): string {
  return `${page + 1}/${pages}`
}

/** Last `n` lines (whole-line scroll). */
export function tailLines<T>(lines: readonly T[], n: number): T[] {
  return n <= 0 ? [] : lines.slice(Math.max(0, lines.length - n))
}

export const STATUS_SEPARATOR = '　'

/**
 * Status line (SPEC §5.2): the status text is never cut; the mode name gets the remaining width,
 * cut with `…`, and is omitted when fewer than 2 of its characters fit.
 */
export function composeStatus(status: string | null, modeName: string, width: number): string {
  const mode = sanitizeGlyphs(modeName).replace(/\n/g, ' ').trim()
  const st = status === null ? '' : status
  if (mode === '') return st
  const prefix = st === '' ? '' : st + STATUS_SEPARATOR
  if (st !== '' && !fits(st, width)) return st
  if (fits(prefix + mode, width)) return prefix + mode
  const cps = Array.from(mode)
  for (let n = cps.length - 1; n >= 2; n--) {
    const cand = prefix + cps.slice(0, n).join('').trimEnd() + ELLIPSIS
    if (fits(cand, width)) return cand
  }
  return st
}

export interface CueFit {
  readonly width: Width
  readonly lines: string[]
}

/**
 * Cue width (SPEC §5.2, I-012, A38): the smallest width ≥ the selected one at which the wrapped
 * body fits one page (3 lines); wide (paged) when it fits at none.
 */
export function chooseCueWidth(body: string, selected: Width, portrait = false): CueFit {
  const start = WIDTHS.indexOf(selected)
  for (const w of WIDTHS.slice(start)) {
    const lines = wrapLines(body, cueInnerWidth(w, portrait))
    if (lines.length <= CUE_BODY_LINES) return { width: w, lines }
  }
  return { width: 'wide', lines: wrapLines(body, cueInnerWidth('wide', portrait)) }
}

/** Width in px of a single line (for tests / diagnostics). */
export function lineWidth(line: string): number {
  return getTextWidth(line)
}
