import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB, deleteAllData, deleteMode, saveMode } from '../src/db'
import { authorizeGithub, captureGithub, eligibleGithub, revokeGithub, stillAuthorized } from '../src/github-grants'
import { BUILTIN_MODES } from '../src/modes'

const destination = { owner: 'sample', repo: 'notes', ownerId: 1, repoId: 2, branch: 'main' }
const github = {
  revision: crypto.randomUUID(),
  apiKey: ['github', 'pat', 'fixture'.repeat(8)].join('_'),
  destination,
  actionsDisabledFor: destination,
}
const settings = SettingsSchema.parse({ ...DEFAULT_SETTINGS, github })
const owner = { settings, active: () => true }
let db: AppDB
afterEach(async () => {
  vi.unstubAllGlobals()
  await db.delete()
})
it.each([
  'save',
  'delete',
  'wipe',
  'replace',
  'private',
  'revoked',
  'duplicate',
  'stale',
  'disconnect',
  'race',
  'covered',
] as const)('invalidates automatic GitHub permission on %s', async (kind) => {
  db = new AppDB(crypto.randomUUID())
  const mode = BUILTIN_MODES[0]!
  await saveMode(db, { ...mode, noSave: false, vaultAuto: { mode: mode.id, consent: crypto.randomUUID() } })
  const stored = (await db.modes.get(mode.id))!
  if (kind === 'stale' || kind === 'covered') {
    if (kind === 'stale') await saveMode(db, stored)
    await expect(
      authorizeGithub(db, stored, undefined, { settings, active: () => kind !== 'covered' }),
    ).rejects.toThrow()
    expect(await db.githubGrants.count()).toBe(0)
    return
  }
  await authorizeGithub(db, stored, undefined, owner)
  const grant = (await db.githubGrants.get(mode.id))!
  expect(await eligibleGithub(grant, stored, settings)).toBe(true)
  expect(JSON.stringify(grant)).not.toContain(github.apiKey)
  if (kind === 'race') {
    await authorizeGithub(db, stored, grant.consent, owner)
    await expect(revokeGithub(db, grant)).rejects.toThrow()
    expect((await db.githubGrants.get(mode.id))?.consent).not.toBe(grant.consent)
    return
  }
  if (kind === 'save') await saveMode(db, stored)
  if (kind === 'delete') await deleteMode(db, mode.id)
  if (kind === 'wipe') await deleteAllData(db)
  if (kind === 'revoked') await revokeGithub(db, grant)
  if (kind === 'duplicate') {
    const other = { ...stored, id: 'another', name: ' ' + stored.name + ' ' }
    await saveMode(db, other)
    await saveMode(db, { ...other, name: '別の会話' })
  }
  const next = {
    ...settings,
    privateMode: kind === 'private',
    github: kind === 'disconnect' ? null : kind === 'replace' ? { ...github, revision: crypto.randomUUID() } : github,
  }
  expect(await eligibleGithub(await db.githubGrants.get(mode.id), stored, next)).toBe(false)
})
it.each(['repo', 'owner', 'branch', 'ownerId', 'repoId'] as const)(
  'rejects destination substitution with the same revision: %s',
  async (field) => {
    db = new AppDB(crypto.randomUUID())
    const mode = BUILTIN_MODES[0]!
    await saveMode(db, { ...mode, noSave: false, vaultAuto: { mode: mode.id, consent: crypto.randomUUID() } })
    const stored = (await db.modes.get(mode.id))!
    await authorizeGithub(db, stored, undefined, owner)
    const grant = (await db.githubGrants.get(mode.id))!
    const changed = { ...destination, [field]: typeof destination[field] === 'number' ? 999 : 'changed' }
    const next = { ...settings, github: { ...github, destination: changed, actionsDisabledFor: changed } }
    expect(await eligibleGithub(grant, stored, next)).toBe(false)
  },
)
it('requires the same permission from before start through dispatch', async () => {
  db = new AppDB(crypto.randomUUID())
  const mode = BUILTIN_MODES[0]!
  await saveMode(db, { ...mode, noSave: false, vaultAuto: { mode: mode.id, consent: crypto.randomUUID() } })
  const stored = (await db.modes.get(mode.id))!
  await authorizeGithub(db, stored, undefined, owner)
  const grant = (await db.githubGrants.get(mode.id))!
  expect(await captureGithub(db, stored, settings, grant.grantedAt)).toBeUndefined()
  expect(await captureGithub(db, stored, settings, grant.grantedAt + 1)).toEqual(grant)
  expect(await stillAuthorized(db, grant, owner)).toBe(true)
  await authorizeGithub(db, stored, grant.consent, owner)
  expect(await stillAuthorized(db, grant, owner)).toBe(false)
})

import { deliverGithub } from '../src/github-submit'
import { session } from './helpers/lifecycle'

it.each([
  'revoke',
  'edited',
  'deleted',
  'wipe',
  'disconnected',
  'disconnectDuring',
  'epoch',
  'delete403',
  'receipt403',
  'access',
  'shared',
  'public',
  'readonly',
  'revokeFailed',
  'offline',
  'unknown',
  'existing',
] as const)('checks automatic permission at dispatch %s', async (kind) => {
  db = new AppDB(crypto.randomUUID())
  const mode = BUILTIN_MODES[0]!
  await saveMode(db, { ...mode, noSave: false, vaultAuto: { mode: mode.id, consent: crypto.randomUUID() } })
  const stored = (await db.modes.get(mode.id))!
  await authorizeGithub(db, stored, undefined, owner)
  const grant = (await db.githubGrants.get(mode.id))!
  const id = crypto.randomUUID()
  await db.sessions.add({
    ...session(id),
    modeId: mode.id,
    endedAt: 100,
    vaultOutcome: 'saved',
    githubOutcome: 'unconfirmed',
  })
  const note = { id: crypto.randomUUID(), speech: '架空の会話', created: 100, sessionId: id, incomplete: false }
  await db.vault.add(note)
  if (kind === 'existing')
    await db.vault.update(note.id, {
      github: { status: 'unknown', attempt: crypto.randomUUID(), started: 1, revision: github.revision },
    })
  const account = { login: destination.owner, id: destination.ownerId, type: 'User' }
  const network = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === 'PUT') throw Error()
    if (kind === 'offline') throw Error()
    if (kind === 'delete403') await db.vault.delete(note.id)
    if (kind === 'receipt403') vi.spyOn(db.vault, 'update').mockRejectedValueOnce(Error())
    if (kind === 'delete403' || kind === 'receipt403' || kind === 'access' || kind === 'revokeFailed')
      return new Response('', { status: 403 })
    if (url.includes('/collaborators')) {
      if (kind === 'epoch') await db.githubEpoch.put({ id: 'current', revision: null })
      if (kind === 'revoke') await revokeGithub(db, grant)
      if (kind === 'edited') await db.sessions.update(id, { transcriptRevision: 2 })
      if (kind === 'deleted') await db.sessions.delete(id)
      if (kind === 'wipe') await db.deletion.add({ scope: 'all', id: crypto.randomUUID() })
      return Response.json(kind === 'shared' ? [account, { id: 222 }] : [account])
    }
    return Response.json(
      url.endsWith('/user')
        ? account
        : url.includes('/branches/')
          ? { name: 'main' }
          : {
              name: 'notes',
              id: 2,
              owner: account,
              private: kind !== 'public',
              visibility: kind === 'public' ? 'public' : 'private',
              archived: false,
              disabled: false,
              fork: false,
              default_branch: 'main',
              permissions: { push: kind !== 'readonly' },
            },
    )
  })
  vi.stubGlobal('fetch', network)
  if (kind === 'revokeFailed') vi.spyOn(db.githubGrants, 'delete').mockRejectedValueOnce(Error())
  await deliverGithub(
    db,
    id,
    grant,
    note,
    {
      ...owner,
      verify: async () => kind !== 'disconnected' && (kind !== 'disconnectDuring' || !network.mock.calls.length),
    },
    new AbortController().signal,
  )
  expect(network.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(kind === 'unknown' ? 1 : 0)
  if (kind === 'existing' || kind === 'disconnected') expect(network).not.toHaveBeenCalled()
  const unsafe = ['delete403', 'receipt403', 'access', 'shared', 'public', 'readonly'].includes(kind)
  if (kind === 'offline') expect(await db.githubGrants.count()).toBe(1)
  if (unsafe) expect(await db.githubGrants.count()).toBe(0)
  expect((await db.sessions.get(id))?.githubOutcome).toBe(
    kind === 'deleted'
      ? undefined
      : kind === 'revokeFailed'
        ? 'revokeFailed'
        : kind === 'access' || kind === 'delete403' || kind === 'receipt403'
          ? 'access'
          : unsafe
            ? 'unsafe'
            : kind === 'offline'
              ? 'failed'
              : kind === 'unknown' || kind === 'wipe'
                ? 'unconfirmed'
                : 'skipped',
  )
  expect(await db.vault.count()).toBe(kind === 'delete403' ? 0 : 1)
})

import { restoreDatabase } from '../src/backup-commit'
import { createSnapshot } from '../src/backup-snapshot'
import { loadModes } from '../src/db'

it('restores the conversation without reviving GitHub or local automatic permissions', async () => {
  db = new AppDB(crypto.randomUUID())
  await loadModes(db)
  const mode = BUILTIN_MODES[0]!
  await saveMode(db, { ...mode, noSave: false, vaultAuto: { mode: mode.id, consent: crypto.randomUUID() } })
  const stored = (await db.modes.get(mode.id))!
  await authorizeGithub(db, stored, undefined, owner)
  const grant = (await db.githubGrants.get(mode.id))!
  const id = crypto.randomUUID()
  await db.sessions.add({
    ...session(id),
    modeId: mode.id,
    endedAt: 100,
    vaultOutcome: 'saved',
    githubOutcome: 'created',
  })
  await db.segments.add({ sessionId: id, at: 1, text: '復元の例', speaker: 'self' })
  const signal = new AbortController().signal
  const { bytes } = await createSnapshot(db, settings, owner.active, signal)
  const snapshot = new TextDecoder().decode(bytes)
  for (const value of [
    github.apiKey,
    grant.consent,
    grant.local,
    grant.revision,
    grant.connection,
    grant.target,
    'githubOutcome',
    'githubGrants',
    'vaultAuto',
  ])
    expect(snapshot).not.toContain(value)
  const target = new AppDB(crypto.randomUUID())
  try {
    await loadModes(target)
    await restoreDatabase(target, bytes, settings, owner.active, signal, () => settings)
    expect(await target.sessions.count()).toBe(1)
    const restored = await target.sessions.toArray()
    expect(restored[0]).not.toHaveProperty('githubOutcome')
    expect((await target.segments.toArray())[0]?.text).toBe('復元の例')
    expect(await target.githubGrants.count()).toBe(0)
    const modes = await target.modes.toArray()
    expect(modes.length).toBeGreaterThan(0)
    expect(modes.every((m) => !m.vaultAuto)).toBe(true)
  } finally {
    await target.delete()
  }
})

import { authorizeDav, captureDav, revokeDav, stillDav } from '../src/github-grants'

it.each(['save', 'delete', 'wipe', 'duplicate', 'github', 'dav', 'changedHost'] as const)(
  'isolates WebDAV and GitHub grants on %s',
  async (kind) => {
    db = new AppDB(crypto.randomUUID())
    const base = BUILTIN_MODES[0]!
    await saveMode(db, { ...base, noSave: false, vaultAuto: { mode: base.id, consent: crypto.randomUUID() } })
    const mode = (await db.modes.get(base.id))!
    const webdav = { revision: github.revision, origin: 'https://dav.example.org', apiKey: 'g2dav_' + 'x'.repeat(43) }
    const both = { ...owner, settings: { ...settings, webdav } }
    await authorizeDav(db, mode, undefined, both)
    expect(await db.githubGrants.count()).toBe(0)
    await authorizeGithub(db, mode, undefined, both)
    const grant = (await captureDav(db, mode, both.settings, Date.now() + 1000))!
    const other = (await db.githubGrants.get(mode.id))!
    expect(grant.target).not.toBe(other.target)
    expect(JSON.stringify(grant)).not.toContain(webdav.apiKey)
    expect(await stillDav(db, grant, both)).toBe(true)
    if (kind === 'save') await saveMode(db, mode)
    if (kind === 'delete') await deleteMode(db, mode.id)
    if (kind === 'wipe') await deleteAllData(db)
    if (kind === 'duplicate') {
      await saveMode(db, { ...mode, id: 'another', name: ' ' + mode.name + ' ' })
      await deleteMode(db, 'another')
    }
    if (kind === 'github') await revokeGithub(db, other)
    if (kind === 'dav') await revokeDav(db, grant)
    const current =
      kind === 'changedHost'
        ? { ...both, settings: { ...both.settings, webdav: { ...webdav, origin: 'https://different.example.org' } } }
        : both
    expect(await stillDav(db, grant, current)).toBe(kind === 'github')
    expect(await stillAuthorized(db, other, current)).toBe(kind === 'dav' || kind === 'changedHost')
  },
)
