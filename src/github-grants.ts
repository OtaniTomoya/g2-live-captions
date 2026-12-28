import { z } from 'zod'
import type { Settings } from './config'
import type { AppDB } from './db'
import { ambiguousFolderMode, type Mode } from './modes'
import { type VaultOwner, vaultGrant } from './vault'

const schema = z.strictObject({
  mode: z.string().min(1).max(64),
  local: z.uuidv4(),
  revision: z.uuidv4(),
  target: z.string().length(44),
  connection: z.uuidv4(),
  consent: z.uuidv4(),
  grantedAt: z.int().nonnegative(),
})
export type GithubGrant = z.infer<typeof schema>
async function targetId(settings: Settings) {
  const saved = settings.github
  if (!saved) return
  const { owner, ownerId, repo, repoId, branch } = saved.destination
  const data = JSON.stringify([saved.revision, owner, ownerId, repo, repoId, branch])
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data))
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
}
export async function eligibleGithub(grant: GithubGrant | undefined, mode: Mode | undefined, settings: Settings) {
  return validGrant(grant, mode, settings) && grant.target === (await targetId(settings))
}
export function validGrant(
  grant: GithubGrant | undefined,
  mode: Mode | undefined,
  settings: Settings,
): grant is GithubGrant {
  const local = vaultGrant(mode, settings)
  return (
    !!grant &&
    schema.safeParse(grant).success &&
    grant.mode === mode?.id &&
    grant.local === local?.consent &&
    grant.revision === local.revision &&
    grant.connection === settings.github?.revision
  )
}
export async function currentGithub(db: AppDB, grant: GithubGrant) {
  const epoch = await db.githubEpoch.get('current')
  return !epoch || epoch.revision === grant.connection
}
export async function authorizeGithub(db: AppDB, mode: Mode, previous: string | undefined, owner: VaultOwner) {
  const local = vaultGrant(mode, owner.settings)
  const grant = schema.parse({
    target: await targetId(owner.settings),
    mode: mode.id,
    local: local?.consent,
    revision: local?.revision,
    connection: owner.settings.github?.revision,
    consent: crypto.randomUUID(),
    grantedAt: Date.now(),
  })
  await db.transaction('rw', db.modes, db.githubGrants, db.githubEpoch, db.deletion, async () => {
    const stored = await db.modes.get(mode.id)
    if (
      !stored ||
      !(await currentGithub(db, grant)) ||
      stored.name !== mode.name ||
      !validGrant(grant, stored, owner.settings) ||
      ambiguousFolderMode(stored, await db.modes.toArray()) ||
      (await db.githubGrants.get(mode.id))?.consent !== previous ||
      (await db.deletion.count()) ||
      !owner.active()
    )
      throw Error()
    await db.githubGrants.put(grant)
    if (!owner.active()) throw Error()
  })
}
export function revokeGithub(db: AppDB, grant: GithubGrant) {
  return db.transaction('rw', db.githubGrants, async () => {
    if ((await db.githubGrants.get(grant.mode))?.consent !== grant.consent) throw Error()
    await db.githubGrants.delete(grant.mode)
  })
}

export async function captureGithub(db: AppDB, mode: Mode, settings: Settings, started: number) {
  const grant = await db.githubGrants.get(mode.id)
  if (!grant || grant.grantedAt >= started || !(await eligibleGithub(grant, mode, settings))) return
  return grant
}
export async function stillAuthorized(db: AppDB, grant: GithubGrant, owner: VaultOwner) {
  if (!owner.active() || grant.target !== (await targetId(owner.settings))) return false
  return db.transaction('r', db.modes, db.githubGrants, db.githubEpoch, db.deletion, async () => {
    const current = await db.githubGrants.get(grant.mode)
    const mode = await db.modes.get(grant.mode)
    return (
      !!mode &&
      (await currentGithub(db, grant)) &&
      current?.consent === grant.consent &&
      current.target === grant.target &&
      validGrant(current, mode, owner.settings) &&
      validGrant(grant, mode, owner.settings) &&
      !ambiguousFolderMode(mode, await db.modes.toArray()) &&
      !(await db.deletion.count()) &&
      owner.active()
    )
  })
}
