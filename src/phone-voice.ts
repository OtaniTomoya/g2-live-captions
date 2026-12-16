import { answerParts, type Part } from './answer-markdown'
import { containsCredential, type Settings } from './config'
import { type AppDB, localDay, usageOn } from './db'
import { abortable } from './llm/client'

export const VOICE_ERROR = '端末の日本語音声を確認してください。読み上げを開始できません。'
export const INTERRUPTED = '読み上げを中断しました。'

export function morning(at: number) {
  const hour = new Date(at).getHours()
  return hour >= 5 && hour < 12
}

export async function greetOnce(db: AppDB, now: () => number, signal: AbortSignal) {
  return db.transaction('rw', db.usage, db.deletion, async () => {
    if (await db.deletion.count()) return false
    const row = await usageOn(db, now())
    const valid = () => {
      const t = now()
      return !signal.aborted && morning(t) && row.day === localDay(t)
    }
    if (row.greeted !== undefined || !valid()) return false
    await db.usage.put({ ...row, greeted: true })
    if (!valid()) throw new Error()
    return true
  })
}

function spoken(parts: Part[]): string {
  return parts
    .map((p) => {
      if (typeof p === 'string') return p
      if (p.tag === 'code' || p.tag === 'pre') return ' '
      const body = spoken(p.children)
      return ['strong', 'em', 'del', 'span'].includes(p.tag) ? body : body + '\n'
    })
    .join('')
}

export function sentences(source: string, settings: Settings) {
  if (source.length > 16000 || typeof Intl.Segmenter !== 'function') return []
  const parts = answerParts(source, settings, false)
  if (!parts) return []
  const text = spoken(parts)
    .replace(/\p{Cf}/gu, '')
    .trim()
  if (!text || containsCredential(text, settings) || containsCredential(text.replace(/\s/gu, ''), settings)) return []
  const chunks: string[] = []
  const graphemes = new Intl.Segmenter('ja')
  for (const { segment } of new Intl.Segmenter('ja', { granularity: 'sentence' }).segment(text)) {
    let chunk = ''
    for (const { segment: g } of graphemes.segment(segment)) {
      if (g.length > 160) return []
      if (chunk.length + g.length > 160) {
        chunks.push(chunk)
        chunk = ''
      }
      chunk += g
    }
    chunks.push(chunk)
  }
  return chunks.map((x) => x.trim()).filter(Boolean)
}

const japanese = (s: SpeechSynthesis) => s.getVoices().find((v) => v.localService && /^ja(-|$)/i.test(v.lang))
export async function voiceReady(signal: AbortSignal) {
  const s = globalThis.speechSynthesis
  if (!s || !globalThis.SpeechSynthesisUtterance || typeof Intl.Segmenter !== 'function') return false
  if (!japanese(s)) {
    let ready!: () => void
    const loaded = new Promise<void>((resolve) => {
      ready = resolve
    })
    const changed = () => {
      if (japanese(s)) ready()
    }
    s.addEventListener('voiceschanged', changed)
    const timer = setTimeout(ready, 1500)
    try {
      await abortable(loaded, signal)
    } finally {
      clearTimeout(timer)
      s.removeEventListener('voiceschanged', changed)
    }
  }
  return !!japanese(s) && !s.speaking && !s.pending && !s.paused
}

export async function playVoice(chunks: string[], signal: AbortSignal, speaking?: (on: boolean) => void) {
  const s = globalThis.speechSynthesis
  for (const text of chunks) {
    signal.throwIfAborted()
    const voice = japanese(s)
    if (!voice || s.pending || s.speaking || s.paused || globalThis.document?.hidden) throw new Error()
    const u = new SpeechSynthesisUtterance(text)
    u.voice = voice
    u.lang = voice.lang
    let timer: ReturnType<typeof setTimeout> | undefined
    let owned = false
    try {
      await abortable(
        new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => reject(new Error()), 5000)
          u.onstart = () => {
            if (!owned || signal.aborted) return
            speaking?.(true)
            clearTimeout(timer)
            timer = setTimeout(() => reject(new Error()), 60000)
          }
          u.onend = () => {
            owned = false
            resolve()
          }
          u.onerror = () => {
            owned = false
            reject(new Error())
          }
          owned = true
          s.speak(u)
        }),
        signal,
      )
    } finally {
      clearTimeout(timer)
      u.onstart = u.onend = u.onerror = null
      speaking?.(false)
      if (owned) {
        owned = false
        s.cancel()
      }
    }
  }
}
