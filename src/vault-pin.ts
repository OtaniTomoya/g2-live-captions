import { liveQuery } from 'dexie'
import { documentCredential, type Settings } from './config'
import type { AppDB } from './db'
import { type VaultNote, vaultMarkdown } from './vault'

export function pinPreview(note: VaultNote, settings: Settings) {
  if (
    typeof Intl.Segmenter !== 'function' ||
    !vaultMarkdown(note, settings) ||
    documentCredential(note.speech, settings)
  )
    return
  let length = 0,
    count = 0
  for (const { segment } of new Intl.Segmenter('ja').segment(note.speech)) {
    if (++count > 600 || length + segment.length > 1200) break
    length += segment.length
  }
  const text = note.speech.slice(0, length)
  if (!text.trim() || documentCredential(text, settings) || documentCredential(JSON.stringify(text), settings)) return
  return { text, truncated: length < note.speech.length }
}

export type PinContext = { text: string; signal: AbortSignal; valid: () => boolean }
export async function pinVault(
  db: AppDB,
  note: VaultNote,
  settings: Settings,
  active: () => boolean,
  onRevoke: () => void,
) {
  const preview = pinPreview(note, settings)
  if (!preview || !active()) return
  const lifetime = new AbortController()
  const signal = lifetime.signal
  const valid = () => !signal.aborted && active()
  const verify = async () => {
    if (!valid()) return false
    try {
      return await db.transaction('r', db.vault, db.deletion, async () => {
        if (await db.deletion.count()) return false
        const current = await db.vault.get(note.id)
        return (
          !!current &&
          current.speech === note.speech &&
          current.source === note.source &&
          current.position === note.position &&
          current.created === note.created &&
          current.sessionId === note.sessionId &&
          current.incomplete === note.incomplete &&
          valid()
        )
      })
    } catch {
      return false
    }
  }
  if (!(await verify()) || !valid()) return
  let subscription: { unsubscribe(): void } | undefined
  function revoke() {
    if (signal.aborted) return
    lifetime.abort()
    subscription?.unsubscribe()
    onRevoke()
  }
  subscription = liveQuery(verify).subscribe({
    next: (ok) => {
      if (!ok) revoke()
    },
    error: revoke,
  })
  return {
    revoke,
    valid,
    async read(): Promise<PinContext | undefined> {
      if (!(await verify()) || !valid()) {
        revoke()
        return
      }
      return { text: preview.text, signal, valid }
    },
  }
}
