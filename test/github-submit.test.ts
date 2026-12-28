import 'fake-indexeddb/auto'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { submitGithub } from '../src/github-submit'
import { sendGithubNote } from '../src/github-vault'
import { syncVault, vaultFilename, vaultMarkdown, vaultRows, vaultZip } from '../src/vault'

vi.mock('../src/github-vault', () => ({ sendGithubNote: vi.fn() }))
const destination = { owner: 'sample', repo: 'notes', ownerId: 1, repoId: 2, branch: 'main' }
const revision = crypto.randomUUID()
const settings = SettingsSchema.parse({
  ...DEFAULT_SETTINGS,
  github: {
    revision,
    apiKey: ['github', 'pat', 'fixture'.repeat(10)].join('_'),
    destination,
    actionsDisabledFor: destination,
  },
})
const note = {
  id: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  created: 100,
  speech: '架空の例',
  incomplete: false,
}
const approval = {
  settings,
  note,
  revision,
  markdown: vaultMarkdown(note, settings)!,
  active: () => true,
  signal: new AbortController().signal,
}
let db: AppDB
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.vault.add(note)
})
afterEach(async () => {
  vi.resetAllMocks()
  await db.delete()
})
it.each(['cancelled', 'access', 'rate', 'conflict', 'unknown', 'unavailable', 'unsafe', 'created'] as const)(
  'records %s once despite simultaneous approvals',
  async (status) => {
    vi.mocked(sendGithubNote).mockImplementation(async () => {
      expect((await db.vault.get(note.id))?.github?.status).toBe('pending')
      return status
    })
    expect(await Promise.all([submitGithub(db, approval), submitGithub(db, approval)])).toEqual([status, 'changed'])
    expect(sendGithubNote).toHaveBeenCalledOnce()
    const row = await db.vault.get(note.id)
    expect(row?.github).toMatchObject({ status, revision })
    expect(vaultMarkdown(row!, settings)).toBe(approval.markdown)
    expect(JSON.stringify(row)).not.toContain('github_pat_')
  },
)
it.each(['deleted', 'changed', 'revision', 'markdown', 'aborted', 'private', 'inactive', 'wipe', 'pending'] as const)(
  'does not start for %s',
  async (kind) => {
    const controller = new AbortController()
    if (kind === 'deleted') await db.vault.delete(note.id)
    if (kind === 'changed') await db.vault.update(note.id, { speech: '変更' })
    if (kind === 'wipe') await db.deletion.add({ scope: 'all', id: crypto.randomUUID() })
    if (kind === 'aborted') controller.abort()
    if (kind === 'pending')
      await db.vault.update(note.id, {
        github: { attempt: crypto.randomUUID(), status: 'pending', revision, started: Date.now() },
      })
    await submitGithub(db, {
      ...approval,
      signal: controller.signal,
      active: () => kind !== 'inactive',
      settings: { ...settings, privateMode: kind === 'private' },
      revision: kind === 'revision' ? crypto.randomUUID() : revision,
      markdown: approval.markdown + (kind === 'markdown' ? '変更' : ''),
    })
    expect(sendGithubNote).not.toHaveBeenCalled()
  },
)
it.each(['delete', 'supersede'] as const)('ignores a late result after %s', async (kind) => {
  const next = { attempt: crypto.randomUUID(), status: 'pending' as const, revision, started: Date.now() }
  vi.mocked(sendGithubNote).mockImplementation(async () => {
    if (kind === 'delete') await db.vault.delete(note.id)
    else await db.vault.update(note.id, { github: next })
    return 'created'
  })
  expect(await submitGithub(db, approval)).toBe('unknown')
  expect(await db.vault.get(note.id)).toEqual(kind === 'delete' ? undefined : { ...note, github: next })
})
it('does not attribute an old receipt to changed text', async () => {
  vi.mocked(sendGithubNote).mockImplementation(async () => {
    await db.vault.update(note.id, { speech: '別の内容' })
    return 'created'
  })
  expect(await submitGithub(db, approval)).toBe('unknown')
  expect((await db.vault.get(note.id))?.github?.status).toBe('unknown')
})
it('keeps GitHub attempt details out of the ZIP and the synced library', async () => {
  vi.mocked(sendGithubNote).mockResolvedValue('created')
  expect(await submitGithub(db, approval)).toBe('created')
  const owner = { settings, active: () => true }
  const rows = await vaultRows(db, owner)
  const receipt = rows[0]?.github
  if (!receipt) throw Error()
  const entries = unzipSync(vaultZip(rows, settings))
  expect(Object.keys(entries)).toEqual([vaultFilename(note)])
  expect(strFromU8(entries[vaultFilename(note)]!)).toBe(approval.markdown)
  expect(await syncVault(db, rows, owner)).toEqual({ added: 1, skipped: 0 })
  const files = await db.files.toArray()
  const bodies = await db.fileBodies.toArray()
  expect(bodies[0]?.body).toBe(approval.markdown)
  for (const key of [receipt.attempt, receipt.revision, settings.github!.apiKey]) {
    expect(JSON.stringify([files, bodies])).not.toContain(key)
  }
})

it.each([0, 59999, 60000, 60001, -86400000])('reads a pending receipt again after %i ms', async (elapsed) => {
  const started = 100000000
  const pending = { attempt: crypto.randomUUID(), status: 'pending' as const, revision, started }
  await db.vault.update(note.id, { github: pending })
  const reload = async () => submitGithub(db, { ...approval, note: (await db.vault.get(note.id))! })
  const now = started + elapsed
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  vi.mocked(sendGithubNote).mockResolvedValue('created')
  try {
    if (elapsed < 60000) {
      expect(await reload()).toBe('waiting')
      expect((await db.vault.get(note.id))?.github).toEqual({ ...pending, started: Math.min(started, now) })
      if (elapsed < 0) {
        clock.mockReturnValue(now + 59999)
        expect(await reload()).toBe('waiting')
      }
      expect(sendGithubNote).not.toHaveBeenCalled()
      clock.mockReturnValue(Math.min(started, now) + 60000)
    }
    expect(await reload()).toBe('created')
    expect(sendGithubNote).toHaveBeenCalledOnce()
  } finally {
    clock.mockRestore()
  }
})
