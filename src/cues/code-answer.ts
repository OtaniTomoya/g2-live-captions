import { containsCredential, type Settings } from '../config'
import { prepareCueText, withoutWebLinks } from '../glasses/text'
import type { Sources } from './web-answer'

// One terminal block is the quick-action wire format. No Markdown rendering.
export const codeInstruction =
  '\nException to the plain text and length rules only when source code is requested: give a short explanation first, then one complete code sample (max 8192 characters) between lines of three backticks, optionally with a language on the opening line. Nothing after it. Never include credentials or source links.'

export const codeNotice = {
  available: 'コードはスマホで確認',
  incomplete: 'コードの形式が不完全です',
  long: 'コードが長すぎます',
  unsafe: 'キーやリンクなどを含むためコードを省略しました',
}

// A malformed opener must not let its contents escape through the prose channel.
const boundary = /^[ \t]*```|```|~~~|^[ \t]*`{1,2}[ \t]*[\w.+#-]*[ \t]*$/m
export function explanation(raw: string) {
  const i = raw.search(boundary)
  return (i < 0 ? raw : raw.slice(0, i)).trimEnd()
}

export function protectedText(text: string, original: Settings, current: Settings, streaming: boolean) {
  const unsafe = (s: string) =>
    containsCredential(s, original) || (original !== current && containsCredential(s, current))
  if (unsafe(text) || unsafe(prepareCueText(text))) return 'キーを含む可能性があるため説明を省略しました'
  // Hold an unfinished token, including markup and invisible separators.
  return streaming ? text.replace(/[\x21-\x7e\p{Cf}]+$/u, '') : text
}

export function codeAnswer(
  raw: string,
  settings: Settings,
  sources?: Sources,
  original: Settings = settings,
): { text: string; code?: string; notice?: string } {
  const start = raw.search(boundary)
  if (start < 0) return { text: raw }
  const text = raw.slice(0, start).trimEnd()
  const reject = (notice: string) => ({ text, notice })
  if (start > 0 && raw[start - 1] !== '\n') return reject(codeNotice.incomplete)
  const block = raw.slice(start).trimEnd()
  if (block.length > 8500) return reject(codeNotice.long)
  const match = /^[ \t]*```[ \t]*[\w.+#-]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/.exec(block)
  const code = match?.[1]
  if (!code?.trim() || code.includes('```') || code.includes('~~~')) return reject(codeNotice.incomplete)
  if (code.length > 8192) return reject(codeNotice.long)
  if (
    containsCredential(code, settings) ||
    (original !== settings && containsCredential(code, original)) ||
    /[\p{Cf}\p{Cs}]/u.test(code) ||
    /\p{Cc}/u.test(code.replace(/[\r\n\t]/g, '')) ||
    (sources && withoutWebLinks(code, sources) !== code)
  )
    return reject(codeNotice.unsafe)
  return { text, code, notice: codeNotice.available }
}
