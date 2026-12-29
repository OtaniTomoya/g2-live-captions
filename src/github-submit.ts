import type { Settings } from './config'
import type { AppDB } from './db'
import type { GithubGrant } from './github-grants'
import { sendGithubNote } from './github-vault'
import { type VaultNote, vaultMarkdown } from './vault'
import { reservedDelivery } from './vault-reservation'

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
  return reservedDelivery(db, {
    service: 'github',
    settings,
    note,
    markdown,
    revision,
    active: allowed,
    automatic: !!automatic,
    deliver: (attempt) =>
      sendGithubNote({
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
      }),
  })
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
