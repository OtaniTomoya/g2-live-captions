import type { AppDB } from './db'
import { type VaultNote, type VaultOwner, vaultMarkdown } from './vault'
import { reservedDelivery } from './vault-reservation'
import { webdav } from './webdav'

type Request = VaultOwner & {
  verify: () => Promise<boolean>
  note: VaultNote
  markdown: string
  revision: string
  signal: AbortSignal
  readOnly: boolean
}
export async function submitWebdav(db: AppDB, request: Request) {
  const { note, settings, markdown, revision, verify, signal, readOnly } = request
  const connection = settings.webdav
  const active = () => !signal.aborted && request.active() && !settings.privateMode && settings.webdav === connection
  if (
    !connection ||
    !active() ||
    revision !== connection.revision ||
    note.source ||
    !markdown ||
    vaultMarkdown(note, settings) !== markdown
  )
    return 'cancelled' as const
  const valid = (saved: VaultNote | undefined, attempt: string) =>
    !!saved &&
    !saved.source &&
    saved.sessionId === note.sessionId &&
    saved.webdav?.attempt === attempt &&
    saved.webdav.revision === revision &&
    saved.webdav.status === (readOnly ? note.webdav?.status : 'pending') &&
    vaultMarkdown(saved, settings) === markdown &&
    active()
  const deliver = async (attempt: string) => {
    const current = async () => {
      if (!active() || !(await verify())) return false
      return db.transaction(
        'r',
        db.deletion,
        db.vault,
        async () => !(await db.deletion.count()) && valid(await db.vault.get(note.id), attempt),
      )
    }
    return webdav({
      kind: 'note',
      origin: connection.origin,
      password: connection.apiKey,
      settings,
      active,
      signal,
      markdown,
      note,
      current,
      readOnly,
    })
  }
  if (!readOnly)
    return reservedDelivery(db, {
      service: 'webdav',
      settings,
      note,
      markdown,
      revision,
      active,
      automatic: false,
      deliver,
    })
  const receipt = note.webdav
  if (!receipt || receipt.revision !== revision) return 'cancelled' as const
  try {
    const result = await deliver(receipt.attempt)
    if (result !== 'verified')
      return result === 'missingFile' || result === 'different' ? result : ('unchecked' as const)
    return await db.transaction('rw', db.deletion, db.vault, async () => {
      const stored = await db.vault.get(note.id)
      if ((await db.deletion.count()) || !valid(stored, receipt.attempt)) return 'changed' as const
      if (
        receipt.status !== 'verified' &&
        receipt.status !== 'matched' &&
        !(receipt.status === 'pending' && Date.now() - receipt.started < 60000)
      )
        await db.vault.update(note.id, { webdav: { ...receipt, status: 'matched' } })
      return 'matched' as const
    })
  } catch {
    return 'unchecked' as const
  }
}
