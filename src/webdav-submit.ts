import type { AppDB } from './db'
import { currentDav, type GithubGrant, stillDav, validDav } from './github-grants'
import { type VaultNote, type VaultOwner, vaultMarkdown } from './vault'
import { reservedDelivery } from './vault-reservation'
import { obsidian, webdav } from './webdav'

type Request = VaultOwner & {
  grant?: GithubGrant
  onSuspension?: (outcome: 'paused' | 'pauseFailed' | 'skipped') => void
  verify: () => Promise<boolean>
  note: VaultNote
  markdown: string
  revision: string
  signal: AbortSignal
  readOnly: boolean
}
export async function submitWebdav(db: AppDB, request: Request, service: 'webdav' | 'obsidian' = 'webdav') {
  if (service === 'obsidian' && request.grant) return 'cancelled' as const
  const { note, settings, markdown, revision, verify, signal, readOnly, grant } = request
  const connection = settings[service]
  const active = () => !signal.aborted && request.active() && !settings.privateMode && settings[service] === connection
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
    saved[service]?.attempt === attempt &&
    saved[service].revision === revision &&
    saved[service].status === (readOnly ? note[service]?.status : 'pending') &&
    vaultMarkdown(saved, settings) === markdown &&
    active()
  const deliver = async (attempt: string) => {
    const current = async () => {
      if (!active() || !(await verify())) return false
      if (grant && !(await stillDav(db, grant, request))) return false
      return db.transaction(
        'r',
        [db.deletion, db.vault, db.sessions, db.modes, db.davEpoch, db.davGrants],
        async () => {
          if (grant) {
            const row = await db.sessions.get(note.sessionId)
            const stored = await db.davGrants.get(grant.mode)
            if (
              !row ||
              row.modeId !== grant.mode ||
              row.vaultOutcome !== 'saved' ||
              row.davOutcome !== 'unconfirmed' ||
              row.saveIncomplete ||
              row.gaps.length > 0 ||
              note.incomplete ||
              row.imported ||
              row.mergeId ||
              row.transcriptRevision ||
              row.endedAt === null ||
              !stored ||
              stored.consent !== grant.consent ||
              stored.target !== grant.target ||
              !validDav(stored, await db.modes.get(grant.mode), settings) ||
              !(await currentDav(db, grant))
            )
              return false
          }
          return !(await db.deletion.count()) && valid(await db.vault.get(note.id), attempt)
        },
      )
    }
    const result = await (service === 'webdav' ? webdav : obsidian)({
      automatic: !!grant,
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
    // Invalidate before recording the refusal, even if the note was deleted.
    if (grant && (result === 'access' || result === 'conflict' || result === 'unsafe')) {
      try {
        const suspension = await db.transaction('rw', db.davGrants, db.davEpoch, db.deletion, async () => {
          if ((await db.deletion.count()) || !(await currentDav(db, grant))) return 'skipped' as const
          await db.davEpoch.put({ id: 'current', revision: null })
          await db.davGrants.clear()
          return 'paused' as const
        })
        request.onSuspension?.(suspension)
      } catch {
        request.onSuspension?.('pauseFailed')
      }
    }
    return result
  }
  if (!readOnly)
    return reservedDelivery(db, {
      service,
      settings,
      note,
      markdown,
      revision,
      active,
      automatic: !!grant,
      deliver,
    })
  const receipt = note[service]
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
        await db.vault.update(note.id, { [service]: { ...receipt, status: 'matched' } })
      return 'matched' as const
    })
  } catch {
    return 'unchecked' as const
  }
}

export async function deliverDav(
  db: AppDB,
  id: string,
  grant: GithubGrant,
  note: VaultNote | undefined,
  owner: VaultOwner & { verify: () => Promise<boolean> },
  signal: AbortSignal,
) {
  let stopped: 'paused' | 'pauseFailed' | 'skipped' | undefined
  const markdown = note && vaultMarkdown(note, owner.settings)
  const result =
    note && !note.incomplete && markdown && !note.webdav && note.sessionId === id && (await stillDav(db, grant, owner))
      ? await submitWebdav(db, {
          ...owner,
          onSuspension: (value) => {
            stopped = value
          },
          grant,
          note,
          markdown,
          revision: grant.connection,
          signal,
          readOnly: false,
        })
      : 'cancelled'
  const davOutcome: NonNullable<import('./db').SessionRow['davOutcome']> =
    stopped ??
    (result === 'verified'
      ? 'verified'
      : result === 'unknown'
        ? 'unconfirmed'
        : result === 'changed' || result === 'cancelled'
          ? 'skipped'
          : 'failed')
  await db.transaction('rw', db.sessions, db.deletion, async () => {
    if (!(await db.deletion.count()) && (await db.sessions.get(id))?.davOutcome === 'unconfirmed')
      await db.sessions.update(id, { davOutcome })
  })
}
