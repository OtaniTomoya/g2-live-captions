import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { containsStoredKey, githubKeyConflict, hasDedicatedKey, type Settings } from './config'
import type { AppDB } from './db'
import {
  branch,
  type GithubDestination,
  githubDestination,
  githubToken,
  login,
  repo,
  sameDestination,
} from './github-connection'
import { abortable } from './llm/client'
import { GITHUB_ORIGIN } from './providers'
import { limitedBody } from './search'
import { type VaultNote, vaultFilename, vaultMarkdown } from './vault'

export { type GithubDestination, githubDestination } from './github-connection'

const id = z.int().positive()
const account = z.object({ id, login, type: z.literal('User') })
const repository = z.object({
  id,
  name: repo,
  owner: account,
  private: z.literal(true),
  visibility: z.literal('private'),
  archived: z.literal(false),
  disabled: z.literal(false),
  fork: z.literal(false),
  default_branch: branch,
  permissions: z.object({ push: z.literal(true) }),
})
type Access = { token: string; settings: Settings; active: () => boolean; signal: AbortSignal }
type Failure = 'cancelled' | 'access' | 'rate' | 'conflict' | 'unknown' | 'unavailable' | 'unsafe'
function client({ settings, token, active, signal }: Access, owner: string, name: string) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)])
  let reason: Failure = 'unavailable'
  let sent = false
  function stop(error: Failure): never {
    reason = error
    throw Error()
  }
  function check() {
    if (signal.aborted || settings.privateMode || !active()) stop('cancelled')
    if (deadline.aborted) stop('unavailable')
  }
  const sensitive = (s: string) =>
    s.replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '').includes(token) ||
    containsStoredKey(s, settings)
  const base = '/repos/' + owner + '/' + name
  async function call(path: string, body?: string) {
    check()
    if (
      githubKeyConflict(token, settings) ||
      hasDedicatedKey(token.slice('github_pat_'.length)) ||
      !login.safeParse(owner).success ||
      !repo.safeParse(name).success ||
      backupCredential(owner, settings) ||
      backupCredential(name, settings) ||
      !githubToken.safeParse(token).success
    )
      stop('unsafe')
    const url = GITHUB_ORIGIN + path
    if (sensitive(url) || (body && sensitive(body))) stop('unsafe')
    if (body) sent = true
    const res = await abortable(
      fetch(url, {
        method: body ? 'PUT' : 'GET',
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/vnd.github+json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body } : {}),
        signal: deadline,
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        credentials: 'omit',
      }),
      deadline,
    )
    if (!body && res.headers.has('Link')) {
      void res.body?.cancel().catch(() => {})
      stop('unsafe')
    }
    if (res.redirected || res.status !== (body ? 201 : 200)) {
      void res.body?.cancel().catch(() => {})
      if (!res.redirected && [401, 403, 404, 409, 422, 429].includes(res.status)) {
        sent = false
        stop(res.status === 429 ? 'rate' : res.status === 409 || res.status === 422 ? 'conflict' : 'access')
      }
      stop('unavailable')
    }
    const raw = await abortable(limitedBody(res, deadline).text(), deadline)
    check()
    if (sensitive(raw)) stop('unsafe')
    return JSON.parse(raw) as unknown
  }
  async function inspect() {
    check()
    const user = account.parse(await call('/user'))
    if (user.login.toLowerCase() !== owner.toLowerCase()) stop('unsafe')
    const collaborators = z
      .array(z.object({ id }))
      .max(1)
      .parse(await call(base + '/collaborators?per_page=2'))
    if (collaborators.some((person) => person.id !== user.id)) stop('unsafe')
    const info = repository.parse(await call(base))
    if (info.owner.id !== user.id || info.owner.login !== user.login || info.name.toLowerCase() !== name.toLowerCase())
      stop('unsafe')
    return { owner: user.login, repo: info.name, ownerId: user.id, repoId: info.id, branch: info.default_branch }
  }
  return {
    check,
    inspect,
    sensitive,
    deadline,
    failure: (): Failure => (sent ? 'unknown' : signal.aborted || !active() ? 'cancelled' : reason),
    async initialized(value: string) {
      if (backupCredential(value, settings) || sensitive(value)) stop('unsafe')
      const result = z.object({ name: branch }).parse(await call(base + '/branches/' + encodeURIComponent(value)))
      if (result.name !== value) stop('unsafe')
    },
    async create(path: string, body: string, length: number, sha: string) {
      const receipt = z.object({
        content: z.object({
          type: z.literal('file'),
          path: z.literal(path),
          size: z.literal(length),
          sha: z.literal(sha),
        }),
      })
      receipt.parse(await call(base + '/contents/' + path, body))
    },
  }
}
export async function inspectGithub(access: Access, owner: string, name: string) {
  if (access.settings.github) return { ok: false as const, reason: 'unsafe' as const }
  const api = client(access, owner, name)
  try {
    const destination = await api.inspect()
    await api.initialized(destination.branch)
    api.check()
    return { ok: true as const, destination }
  } catch {
    return { ok: false as const, reason: api.failure() }
  }
}

import { currentGithub, type GithubGrant, validGrant } from './github-grants'

type Delivery = Access & {
  automatic?: { grant: GithubGrant; verify: () => Promise<boolean> }
  attempt?: string
  db: AppDB
  note: VaultNote
  destination: GithubDestination
  actionsDisabledFor: GithubDestination
}
export async function sendGithubNote(input: Delivery): Promise<Failure | 'created'> {
  const { settings, note, db } = input
  const target = githubDestination.safeParse(input.destination).data
  const confirmed = githubDestination.safeParse(input.actionsDisabledFor).data
  if (!target || !confirmed || !sameDestination(target, confirmed) || note.source) return 'unsafe'
  const saved = settings.github
  if (
    !saved ||
    saved.apiKey !== input.token ||
    !sameDestination(saved.destination, target) ||
    !sameDestination(saved.actionsDisabledFor, confirmed)
  )
    return 'unsafe'
  const api = client(input, target.owner, target.repo)
  try {
    api.check()
    const markdown = vaultMarkdown(note, settings)
    if (!markdown || api.sensitive(markdown)) return 'unsafe'
    const path = vaultFilename(note)
    const bytes = new TextEncoder().encode(markdown)
    // Git blob ID for receipt matching, not a security guarantee.
    const blob = new TextEncoder().encode('blob ' + bytes.length + '\0' + markdown)
    const digest = await abortable(crypto.subtle.digest('SHA-1', blob), api.deadline)
    const sha = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
    const content = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))
    const body = JSON.stringify({ branch: target.branch, message: 'Add Markdown note', content })
    const checkPermission = async () => {
      if (input.automatic && !(await abortable(input.automatic.verify(), api.deadline))) return false
      return abortable(
        db.transaction(
          'r',
          [db.vault, db.deletion, db.sessions, db.modes, db.githubGrants, db.githubEpoch],
          async () => {
            const grant = input.automatic?.grant
            if (grant) {
              const session = await db.sessions.get(note.sessionId)
              const current = await db.githubGrants.get(grant.mode)
              const mode = await db.modes.get(grant.mode)
              if (
                !session ||
                !(await currentGithub(db, grant)) ||
                session.modeId !== grant.mode ||
                session.vaultOutcome !== 'saved' ||
                session.githubOutcome !== 'unconfirmed' ||
                session.saveIncomplete ||
                session.imported ||
                session.mergeId ||
                session.transcriptRevision ||
                session.endedAt === null ||
                !current ||
                current.consent !== grant.consent ||
                current.target !== grant.target ||
                !validGrant(current, mode, settings) ||
                !validGrant(grant, mode, settings)
              )
                return false
            }
            const stored = await db.vault.get(note.id)
            return (
              !!stored &&
              stored.github?.attempt === input.attempt &&
              (!input.attempt || stored.github?.status === 'pending') &&
              !stored.source &&
              stored.sessionId === note.sessionId &&
              vaultMarkdown(stored, settings) === markdown &&
              !(await db.deletion.count())
            )
          },
        ),
        api.deadline,
      )
    }
    const current = input.automatic ? () => checkPermission().catch(() => false) : checkPermission
    if (!(await current())) return 'cancelled'
    await api.initialized(target.branch)
    const actual = await api.inspect()
    if (!sameDestination(actual, target)) return 'unsafe'
    if (!(await current())) return 'cancelled'
    await api.create(path, body, bytes.length, sha)
    return 'created'
  } catch (error) {
    const failure = api.failure()
    // A rejected identity or repository schema invalidates unattended delivery.
    // After PUT a malformed receipt must still be treated as unknown.
    if (failure === 'unavailable' && error instanceof z.ZodError) return 'unsafe'
    return failure
  }
}
