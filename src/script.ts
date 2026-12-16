import { marked } from 'marked'
import type { AppDB } from './db'
import { importOffice, importText, textProblem } from './files'
import { epoch } from './notes'
import { pdfText } from './pdf-import'
import { type Result, TaskExpired } from './tasks'

export type ScriptRow = { id: 'latest'; revision: string; body?: string }
export type ScriptSnapshot = { generation: string; revision: string | undefined; body: string | undefined }
export const normalizeScript = (text: string) => text.replace(/\r\n?/g, '\n')
export function scriptProblem(body: string) {
  if (body.length > 120000 || Array.from(body).length > 60000) return '台本は6万文字以内にしてください。'
  return textProblem(body)
}
export async function readScript(file: File, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
  if (!/\.(?:txt|md|markdown|docx|pdf)$/i.test(file.name)) throw new Error()
  const text = /\.pdf$/i.test(file.name)
    ? await pdfText(file.slice(), deadline, false)
    : (await (/\.docx$/i.test(file.name) ? importOffice : importText)(file, deadline)).body
  deadline.throwIfAborted()
  return normalizeScript(text)
}
export function scriptSections(text: string) {
  const headings: { offset: number; title: string }[] = []
  let offset = 0
  for (const token of marked.lexer(text)) {
    if (token.type === 'heading' && /^ {0,3}#{1,6}(?=[ \t\n]|$)/.test(token.raw) && text.startsWith(token.raw, offset))
      headings.push({ offset, title: token.text })
    offset += token.raw.length
  }
  return headings
}
export function scriptSnapshot(db: AppDB): Promise<ScriptSnapshot> {
  return db.transaction('r', db.script, db.noteEpoch, db.deletion, async () => {
    if (await db.deletion.get('all')) throw new Error()
    const row = await db.script.get('latest')
    return { generation: await epoch(db), revision: row?.revision, body: row?.body }
  })
}
export function writeScript(
  db: AppDB,
  before: ScriptSnapshot,
  input: string | null,
  active: () => boolean,
): Promise<Result> {
  const body = input === null ? null : normalizeScript(input)
  return db.transaction('rw', db.script, db.noteEpoch, db.deletion, async (): Promise<Result> => {
    if (
      (await db.deletion.get('all')) ||
      (await epoch(db)) !== before.generation ||
      (await db.script.get('latest'))?.revision !== before.revision
    )
      return 'changed'
    if (!active()) return 'expired'
    if (body === null ? !before.body : scriptProblem(body)) return 'invalid'
    // Keep a version even on removal so a stale initially-empty editor cannot resurrect a draft.
    await db.script.put({ id: 'latest', revision: crypto.randomUUID(), ...(body !== null && { body }) })
    if (!active()) throw new TaskExpired()
    return 'saved'
  })
}
