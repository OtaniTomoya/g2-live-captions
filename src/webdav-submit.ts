import type { AppDB } from './db'
import {
  currentDav,
  currentObsidian,
  type GithubGrant,
  stillDav,
  stillObsidian,
  validDav,
  validObsidian,
} from './github-grants'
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
  const obs = service === 'obsidian'
  const grants = obs ? db.obsGrants : db.davGrants
  const epochs = obs ? db.obsEpoch : db.davEpoch
  const bound = obs ? currentObsidian : currentDav
  const outcome = obs ? 'obsOutcome' : 'davOutcome'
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
    const checkPermission = async () => {
      if (!active() || !(await verify())) return false
      if (grant && !(await (service === 'obsidian' ? stillObsidian : stillDav)(db, grant, request))) return false
      return db.transaction('r', [db.deletion, db.vault, db.sessions, db.modes, epochs, grants], async () => {
        if (grant) {
          const row = await db.sessions.get(note.sessionId)
          const stored = await grants.get(grant.mode)
          if (
            !row ||
            row.modeId !== grant.mode ||
            row.vaultOutcome !== 'saved' ||
            row[outcome] !== 'unconfirmed' ||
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
            !(obs ? validObsidian : validDav)(stored, await db.modes.get(grant.mode), settings) ||
            !(await bound(db, grant))
          )
            return false
        }
        return !(await db.deletion.count()) && valid(await db.vault.get(note.id), attempt)
      })
    }
    const current = grant ? () => checkPermission().catch(() => false) : checkPermission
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
        const suspension = await db.transaction('rw', grants, epochs, db.deletion, async () => {
          if ((await db.deletion.count()) || !(await bound(db, grant))) return 'skipped' as const
          await epochs.put({ id: 'current', revision: null })
          await grants.clear()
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
  service: 'webdav' | 'obsidian' = 'webdav',
) {
  const outcome = service === 'obsidian' ? 'obsOutcome' : 'davOutcome'
  let stopped: 'paused' | 'pauseFailed' | 'skipped' | undefined
  const markdown = note && vaultMarkdown(note, owner.settings)
  const result =
    note &&
    !note.incomplete &&
    markdown &&
    !note[service] &&
    note.sessionId === id &&
    (await (service === 'obsidian' ? stillObsidian : stillDav)(db, grant, owner))
      ? await submitWebdav(
          db,
          {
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
          },
          service,
        )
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
    if (!(await db.deletion.count()) && (await db.sessions.get(id))?.[outcome] === 'unconfirmed')
      await db.sessions.update(id, { [outcome]: davOutcome })
  })
}
