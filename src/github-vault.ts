import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { containsStoredKey, type Settings } from './config'
import type { AppDB } from './db'
import { abortable } from './llm/client'
import { GITHUB_ORIGIN } from './providers'
import { limitedBody } from './search'
import { type VaultNote, vaultFilename, vaultMarkdown } from './vault'

const login = z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/)
const repo = z
  .string()
  .regex(/^[a-zA-Z0-9_.-]{1,100}$/)
  .refine((s) => s !== '.' && s !== '..')
const branch = z
  .string()
  .min(1)
  .max(255)
  .refine((s) => !/[\p{C}\s?#%\\]/u.test(s) && !s.split('/').some((v) => !v || v === '.' || v === '..'))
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
export const githubDestination = z.strictObject({ owner: login, repo, ownerId: id, repoId: id, branch })
export type GithubDestination = z.infer<typeof githubDestination>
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
      containsStoredKey(token, settings) ||
      !login.safeParse(owner).success ||
      !repo.safeParse(name).success ||
      backupCredential(owner, settings) ||
      backupCredential(name, settings) ||
      !/^github_pat_[A-Za-z0-9_]{32,244}$/.test(token)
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
function sameDestination(a: GithubDestination, b: GithubDestination) {
  return (
    a.ownerId === b.ownerId &&
    a.repoId === b.repoId &&
    a.owner === b.owner &&
    a.repo === b.repo &&
    a.branch === b.branch
  )
}
type Delivery = Access & {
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
    const current = () =>
      abortable(
        db.transaction('r', db.vault, db.deletion, async () => {
          const stored = await db.vault.get(note.id)
          return (
            !!stored &&
            !stored.source &&
            stored.sessionId === note.sessionId &&
            vaultMarkdown(stored, settings) === markdown &&
            !(await db.deletion.count())
          )
        }),
        api.deadline,
      )
    if (!(await current())) return 'cancelled'
    await api.initialized(target.branch)
    const actual = await api.inspect()
    if (!sameDestination(actual, target)) return 'unsafe'
    if (!(await current())) return 'cancelled'
    await api.create(path, body, bytes.length, sha)
    return 'created'
  } catch {
    return api.failure()
  }
}
