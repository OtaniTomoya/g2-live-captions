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
function permissions(service: 'github' | 'webdav' | 'obsidian') {
  const grants = service === 'github' ? 'githubGrants' : service === 'obsidian' ? 'obsGrants' : 'davGrants'
  const epochs = service === 'github' ? 'githubEpoch' : service === 'obsidian' ? 'obsEpoch' : 'davEpoch'
  async function targetId(settings: Settings) {
    const saved = settings[service]
    if (!saved) return
    const data =
      'destination' in saved
        ? JSON.stringify([
            saved.revision,
            saved.destination.owner,
            saved.destination.ownerId,
            saved.destination.repo,
            saved.destination.repoId,
            saved.destination.branch,
          ])
        : service === 'obsidian'
          ? JSON.stringify([service, saved.revision, saved.origin, '/vault/G2/'])
          : JSON.stringify(['webdav', saved.revision, saved.origin, '/vault/', 'g2'])
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data))
    return btoa(String.fromCharCode(...new Uint8Array(bytes)))
  }
  async function eligibleGithub(grant: GithubGrant | undefined, mode: Mode | undefined, settings: Settings) {
    return validGrant(grant, mode, settings) && grant.target === (await targetId(settings))
  }
  function validGrant(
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
      grant.connection === settings[service]?.revision
    )
  }
  async function currentGithub(db: AppDB, grant: GithubGrant) {
    const epoch = await db[epochs].get('current')
    return !epoch || epoch.revision === grant.connection
  }
  async function authorizeGithub(db: AppDB, mode: Mode, previous: string | undefined, owner: VaultOwner) {
    const local = vaultGrant(mode, owner.settings)
    const grant = schema.parse({
      target: await targetId(owner.settings),
      mode: mode.id,
      local: local?.consent,
      revision: local?.revision,
      connection: owner.settings[service]?.revision,
      consent: crypto.randomUUID(),
      grantedAt: Date.now(),
    })
    await db.transaction('rw', db.modes, db[grants], db[epochs], db.deletion, async () => {
      const stored = await db.modes.get(mode.id)
      if (
        !stored ||
        !(await currentGithub(db, grant)) ||
        stored.name !== mode.name ||
        !validGrant(grant, stored, owner.settings) ||
        ambiguousFolderMode(stored, await db.modes.toArray()) ||
        (await db[grants].get(mode.id))?.consent !== previous ||
        (await db.deletion.count()) ||
        !owner.active()
      )
        throw Error()
      await db[grants].put(grant)
      if (!owner.active()) throw Error()
    })
  }
  function revokeGithub(db: AppDB, grant: GithubGrant) {
    return db.transaction('rw', db[grants], async () => {
      if ((await db[grants].get(grant.mode))?.consent !== grant.consent) throw Error()
      await db[grants].delete(grant.mode)
    })
  }

  async function captureGithub(db: AppDB, mode: Mode, settings: Settings, started: number) {
    const grant = await db[grants].get(mode.id)
    if (!grant || !(await eligibleGithub(grant, mode, settings))) return
    return grant.grantedAt >= started ? null : grant
  }
  async function stillAuthorized(db: AppDB, grant: GithubGrant, owner: VaultOwner) {
    try {
      if (!owner.active() || grant.target !== (await targetId(owner.settings))) return false
      return await db.transaction('r', db.modes, db[grants], db[epochs], db.deletion, async () => {
        const current = await db[grants].get(grant.mode)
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
    } catch {
      return false
    }
  }

  return { eligibleGithub, validGrant, currentGithub, authorizeGithub, revokeGithub, captureGithub, stillAuthorized }
}
export const {
  eligibleGithub,
  validGrant,
  currentGithub,
  authorizeGithub,
  revokeGithub,
  captureGithub,
  stillAuthorized,
} = permissions('github')
export const {
  validGrant: validDav,
  currentGithub: currentDav,
  authorizeGithub: authorizeDav,
  revokeGithub: revokeDav,
  captureGithub: captureDav,
  stillAuthorized: stillDav,
} = permissions('webdav')

export const {
  currentGithub: currentObsidian,
  authorizeGithub: authorizeObsidian,
  captureGithub: captureObsidian,
  stillAuthorized: stillObsidian,
  validGrant: validObsidian,
  revokeGithub: revokeObsidian,
} = permissions('obsidian')
