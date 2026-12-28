import type { Settings } from './config'
import type { AppDB } from './db'
import type { GithubGrant } from './github-grants'
import { sendGithubNote } from './github-vault'
import { type VaultNote, vaultMarkdown } from './vault'

type Approval = {
  automatic?: { grant: GithubGrant; verify: () => Promise<boolean> }
  settings: Settings
  note: VaultNote
  markdown: string
  revision: string
  active: () => boolean
  signal: AbortSignal
}
export async function submitGithub(
  db: AppDB,
  { settings, note, markdown, revision, active, signal, automatic }: Approval,
) {
  const saved = settings.github
  const allowed = () =>
    active() && !signal.aborted && !settings.privateMode && settings.github === saved && saved?.revision === revision
  if (!saved || !allowed() || !markdown || note.source || vaultMarkdown(note, settings) !== markdown)
    return 'cancelled' as const
  const attempt = crypto.randomUUID()
  try {
    const reserved = await db.transaction('rw', db.vault, db.deletion, async () => {
      const current = await db.vault.get(note.id)
      if (
        (automatic && current?.github) ||
        !current ||
        current.source ||
        current.sessionId !== note.sessionId ||
        vaultMarkdown(current, settings) !== markdown ||
        current.github?.attempt !== note.github?.attempt ||
        current.github?.status !== note.github?.status ||
        (await db.deletion.count()) ||
        !allowed()
      )
        return false
      const now = Date.now()
      if (current.github?.status === 'pending' && now - current.github.started < 60000) {
        // Restart the guard on rollback without releasing an in-flight attempt.
        if (now < current.github.started)
          await db.vault.update(note.id, { github: { ...current.github, started: now } })
        return 'waiting' as const
      }
      await db.vault.update(note.id, { github: { attempt, revision, started: now, status: 'pending' } })
      return true
    })
    if (reserved === 'waiting') return reserved
    if (!reserved) return 'changed' as const
  } catch {
    return 'storage' as const
  }
  try {
    const status = await sendGithubNote({
      ...(automatic ? { automatic } : {}),
      settings,
      note,
      db,
      attempt,
      active: allowed,
      signal,
      token: saved.apiKey,
      destination: saved.destination,
      actionsDisabledFor: saved.actionsDisabledFor,
    })
    const recorded = await db
      .transaction('rw', db.vault, async () => {
        const current = await db.vault.get(note.id)
        if (current?.github?.attempt !== attempt || current.github.status !== 'pending') return false
        const unchanged =
          !current.source && current.sessionId === note.sessionId && vaultMarkdown(current, settings) === markdown
        const count = await db.vault.update(note.id, {
          github: { ...current.github, status: unchanged ? status : 'unknown' },
        })
        return unchanged && count === 1
      })
      .catch(() => false)
    if (automatic && (status === 'unsafe' || status === 'access')) return status
    return recorded ? status : 'unknown'
  } catch {
    return 'unknown' as const
  }
}

import { revokeGithub, stillAuthorized } from './github-grants'
import type { VaultOwner } from './vault'
export async function deliverGithub(
  db: AppDB,
  sessionId: string,
  grant: GithubGrant,
  note: VaultNote | undefined,
  owner: VaultOwner & { verify: () => Promise<boolean> },
  signal: AbortSignal,
) {
  const { settings, active } = owner
  const markdown = note && vaultMarkdown(note, settings)
  const status =
    note && note.sessionId === sessionId && !note.github && markdown && (await stillAuthorized(db, grant, owner))
      ? await submitGithub(db, {
          settings,
          active,
          signal,
          automatic: { grant, verify: owner.verify },
          revision: grant.connection,
          note,
          markdown,
        })
      : 'cancelled'
  const stopped =
    status === 'unsafe' || status === 'access'
      ? await revokeGithub(db, grant).then(
          () => status,
          () => 'revokeFailed' as const,
        )
      : undefined
  const githubOutcome: NonNullable<import('./db').SessionRow['githubOutcome']> =
    stopped ??
    (status === 'created'
      ? 'created'
      : status === 'unknown'
        ? 'unconfirmed'
        : status === 'cancelled' || status === 'changed'
          ? 'skipped'
          : 'failed')
  await db.transaction('rw', db.sessions, db.deletion, async () => {
    if (!(await db.deletion.count()) && (await db.sessions.get(sessionId))?.githubOutcome === 'unconfirmed')
      await db.sessions.update(sessionId, { githubOutcome })
  })
}
