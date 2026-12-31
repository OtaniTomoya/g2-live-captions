import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createSnapshot } from '../src/backup-snapshot'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { session } from './helpers/lifecycle'

let db: AppDB
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const id = crypto.randomUUID()
const run = () => createSnapshot(db, settings, () => true, new AbortController().signal)
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.open()
  await db.sessions.add({ ...session(id), endedAt: 50 })
})
afterEach(async () => {
  await db.delete()
})

import { restoreDatabase } from '../src/backup-commit'
import { deleteAllData, loadModes } from '../src/db'

let target: AppDB
beforeEach(async () => {
  target = new AppDB(crypto.randomUUID())
  await target.open()
  await loadModes(target)
  await loadModes(db)
  await db.segments.add({ id: 123, sessionId: id, text: '例', speaker: 'self', at: 1 })
})
afterEach(async () => {
  await target.delete()
})
const restore = async (signal = new AbortController().signal) =>
  restoreDatabase(
    target,
    (await run()).bytes,
    settings,
    () => true,
    signal,
    () => settings,
  )
it('only restores once and leaves historical usage alone', async () => {
  const usage = { day: '2026-12-27', llmCalls: 1, costUsd: null }
  await target.usage.put(usage)
  await restore()
  expect(await target.segments.get(123)).toMatchObject({ sessionId: id, text: '例' })
  expect(await target.usage.toArray()).toEqual([usage])
  await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
})
it('preserves a changed built-in mode', async () => {
  await target.modes.update('conversation', { name: '変更' })
  await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
  expect((await target.modes.get('conversation'))?.name).toBe('変更')
  expect(await target.sessions.count()).toBe(0)
})
it('rolls back previously inserted rows if writing speech fails', async () => {
  const modes = await target.modes.toArray()
  target.segments.hook('creating', () => {
    throw Error('private example')
  })
  await expect(restore()).rejects.toMatchObject({ reason: 'invalid', message: 'backup unavailable' })
  expect(await target.sessions.count()).toBe(0)
  expect(await target.modes.toArray()).toEqual(modes)
})
it('rolls back cancellation while writing', async () => {
  const controller = new AbortController()
  target.segments.hook('creating', () => controller.abort())
  await expect(restore(controller.signal)).rejects.toMatchObject({ reason: 'cancelled' })
  expect(await target.sessions.count()).toBe(0)
  expect(await target.segments.count()).toBe(0)
})
it('must own its transaction and rejects a lost foreground grant', async () => {
  const { bytes } = await run()
  await target.transaction('rw', target.tables, async () => {
    await expect(
      restoreDatabase(
        target,
        bytes,
        settings,
        () => true,
        new AbortController().signal,
        () => settings,
      ),
    ).rejects.toMatchObject({ reason: 'unavailable' })
  })
  let owner = true
  target.segments.hook('creating', () => {
    owner = false
  })
  await expect(
    restoreDatabase(
      target,
      bytes,
      settings,
      () => owner,
      new AbortController().signal,
      () => settings,
    ),
  ).rejects.toMatchObject({ reason: 'cancelled' })
  expect(await target.sessions.count()).toBe(0)
})
it('blocks pending deletion, retention and an existing memory grant', async () => {
  await target.deletion.put({ id: 'pending', scope: 'privacy' })
  await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
  await target.deletion.clear()
  await target.retention.put({
    id: 'local',
    days: 30,
    revision: crypto.randomUUID(),
    checked: 100,
    pending: [{ id, end: 50, since: 90 }],
  })
  await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
  await target.retention.clear()
  await target.memoryGrants.put({ id: 'agent', generation: crypto.randomUUID() })
  await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
  expect(await target.sessions.count()).toBe(0)
})
it('preserves auto-increment headroom and rejects out-of-range dates', async () => {
  const { bytes } = await run()
  const data = JSON.parse(new TextDecoder().decode(bytes))
  const encode = () => new TextEncoder().encode(JSON.stringify(data))
  const c = data.conversations[0]
  const row = c.speech.segments[0]
  row.id = Number.MAX_SAFE_INTEGER
  await expect(
    restoreDatabase(
      target,
      encode(),
      settings,
      () => true,
      new AbortController().signal,
      () => settings,
    ),
  ).rejects.toMatchObject({ reason: 'invalid' })
  row.id = 123
  c.info.startedAt = 1e20
  await expect(
    restoreDatabase(
      target,
      encode(),
      settings,
      () => true,
      new AbortController().signal,
      () => settings,
    ),
  ).rejects.toMatchObject({ reason: 'invalid' })
  c.info.startedAt = 0
  row.at = -1e20
  await expect(
    restoreDatabase(
      target,
      encode(),
      settings,
      () => true,
      new AbortController().signal,
      () => settings,
    ),
  ).rejects.toMatchObject({ reason: 'invalid' })
  expect(await target.sessions.count()).toBe(0)
})
it('requires fresh approval for AI use bound to the exact settings through commit', async () => {
  const { bytes } = await run()
  for (const approval of [undefined, { ...settings }]) {
    await expect(
      restoreDatabase(
        target,
        bytes,
        settings,
        () => true,
        new AbortController().signal,
        () => approval,
      ),
    ).rejects.toMatchObject({ reason: 'unavailable' })
  }
  let allowed = true
  target.segments.hook('creating', () => {
    allowed = false
  })
  await expect(
    restoreDatabase(
      target,
      bytes,
      settings,
      () => true,
      new AbortController().signal,
      () => (allowed ? settings : undefined),
    ),
  ).rejects.toMatchObject({ reason: 'unavailable' })
  expect(await target.sessions.count()).toBe(0)
})
it('does not add an empty template row to the source row budget', async () => {
  await restore()
  expect(await target.recapSettings.count()).toBe(0)
})
it('requires a fresh approval after the retention policy changes', async () => {
  const { bytes } = await run()
  const policy = { id: 'local' as const, revision: crypto.randomUUID(), days: 30 as const, checked: 0, pending: [] }
  const attempt = () =>
    restoreDatabase(
      target,
      bytes,
      settings,
      () => true,
      new AbortController().signal,
      () => settings,
      policy,
    )
  await target.retention.put({ ...policy, revision: crypto.randomUUID() })
  await expect(attempt()).rejects.toMatchObject({ reason: 'unavailable' })
  await target.retention.put({ ...policy, days: 90 })
  await expect(attempt()).rejects.toMatchObject({ reason: 'unavailable' })
  await target.retention.clear()
  await expect(attempt()).rejects.toMatchObject({ reason: 'unavailable' })
  expect(await target.sessions.count()).toBe(0)
  await target.retention.put(policy)
  await attempt()
  expect(await target.sessions.count()).toBe(1)
  expect(await target.retention.get('local')).toEqual(policy)
})

it.each(['wipe', 'disconnect', 'connected'] as const)(
  'preserves the local GitHub connection guard after %s on restore',
  async (kind) => {
    const revision = kind === 'connected' ? crypto.randomUUID() : null
    if (kind === 'wipe') await deleteAllData(target)
    else await target.githubEpoch.put({ id: 'current', revision })
    await db.githubEpoch.put({ id: 'current', revision: crypto.randomUUID() })
    await restore()
    expect(await target.githubEpoch.toArray()).toEqual([{ id: 'current', revision }])
    expect(await target.githubGrants.count()).toBe(0)
    expect(await target.segments.get(123)).toMatchObject({ sessionId: id, text: '例' })
  },
)
it('does not waive the empty target requirement for GitHub delivery grants', async () => {
  const connection = crypto.randomUUID()
  await target.githubEpoch.put({ id: 'current', revision: connection })
  const grant = {
    connection,
    mode: 'conversation',
    local: crypto.randomUUID(),
    revision: crypto.randomUUID(),
    consent: crypto.randomUUID(),
    grantedAt: 42,
    target: 'a'.repeat(44),
  }
  await target.githubGrants.add(grant)
  await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
  expect(await target.githubGrants.toArray()).toEqual([grant])
  expect(await target.sessions.count()).toBe(0)
})

it.each(['wipe', 'disconnect', 'connected'] as const)(
  'preserves the local WebDAV connection guard after %s on restore',
  async (kind) => {
    const revision = kind === 'connected' ? crypto.randomUUID() : null
    if (kind === 'wipe') await deleteAllData(target)
    else await target.davEpoch.put({ id: 'current', revision })
    await db.davEpoch.put({ id: 'current', revision: crypto.randomUUID() })
    await restore()
    expect(await target.davEpoch.toArray()).toEqual([{ id: 'current', revision }])
    expect(await target.davGrants.count()).toBe(0)
    expect(await target.segments.get(123)).toMatchObject({ sessionId: id, text: '例' })
  },
)
it('does not waive the empty target requirement for WebDAV delivery grants', async () => {
  const connection = crypto.randomUUID()
  await target.davEpoch.put({ id: 'current', revision: connection })
  const grant = {
    connection,
    mode: 'conversation',
    local: crypto.randomUUID(),
    revision: crypto.randomUUID(),
    consent: crypto.randomUUID(),
    grantedAt: 42,
    target: 'a'.repeat(44),
  }
  await target.davGrants.add(grant)
  await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
  expect(await target.davGrants.toArray()).toEqual([grant])
  expect(await target.sessions.count()).toBe(0)
})

it.each(['wipe', 'disconnect', 'connected'] as const)(
  'preserves the local Obsidian connection guard after %s on restore',
  async (kind) => {
    const revision = kind === 'connected' ? crypto.randomUUID() : null
    if (kind === 'wipe') await deleteAllData(target)
    else await target.obsEpoch.put({ id: 'current', revision })
    await db.obsEpoch.put({ id: 'current', revision: crypto.randomUUID() })
    await restore()
    expect(await target.obsEpoch.toArray()).toEqual([{ id: 'current', revision }])
    expect(await target.obsGrants.count()).toBe(0)
    expect(await target.segments.get(123)).toMatchObject({ sessionId: id, text: '例' })
  },
)
it('does not waive the empty target requirement for Obsidian delivery grants', async () => {
  const connection = crypto.randomUUID()
  await target.obsEpoch.put({ id: 'current', revision: connection })
  const grant = {
    connection,
    mode: 'conversation',
    local: crypto.randomUUID(),
    revision: crypto.randomUUID(),
    consent: crypto.randomUUID(),
    grantedAt: 42,
    target: 'a'.repeat(44),
  }
  await target.obsGrants.add(grant)
  await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
  expect(await target.obsGrants.toArray()).toEqual([grant])
  expect(await target.sessions.count()).toBe(0)
})

import { commitIncoming, selectTaskList } from '../src/task-links'

it('restores only local task content without the external selection or binding', async () => {
  const selection = (await selectTaskList(
    db,
    'google',
    undefined,
    { account: 'exampleAccount', list: 'exampleList' },
    () => true,
  ))!
  const local = await commitIncoming(
    db,
    {
      selection,
      version: 'exampleVersion',
      remote: 'exampleRemote',
      kind: 'createLocal',
      value: { title: '確認項目', due: null, done: false },
    },
    settings,
    () => true,
  )
  const snapshot = new TextDecoder().decode((await run()).bytes)
  for (const id of [
    selection.account,
    selection.list,
    selection.generation,
    selection.importStamp,
    'exampleRemote',
    'exampleVersion',
    (await db.taskLinks.get(local))!.stamp,
  ]) {
    expect(snapshot).not.toContain(id)
  }
  await restore()
  expect(await target.taskSelections.count()).toBe(0)
  expect(await target.taskLinks.count()).toBe(0)
  expect(await target.tasks.toArray()).toMatchObject([{ title: '確認項目', status: 'open', imported: true }])
})
it('requires clearing a selected list before restoring an empty device', async () => {
  const selection = await selectTaskList(target, 'caldav', undefined, { account: 'a', list: 'b' }, () => true)
  await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
  expect(await target.taskSelections.get('caldav')).toEqual(selection)
  await selectTaskList(target, 'caldav', selection!.generation, null, () => true)
  await restore()
  expect(await target.sessions.count()).toBe(1)
})
it.each([null, crypto.randomUUID()])(
  '§251 restores history without importing or replacing the local Todoist generation %#',
  async (revision) => {
    const original = crypto.randomUUID()
    await db.todoistEpoch.put({ id: 'current', revision: original })
    await target.todoistEpoch.put({ id: 'current', revision })
    expect(new TextDecoder().decode((await run()).bytes)).not.toContain(original)
    await restore()
    expect((await target.todoistEpoch.get('current'))?.revision).toBe(revision)
    expect(await target.sessions.get(id)).toBeDefined()
  },
)
it.each([null, crypto.randomUUID()])(
  '§262 restores history without importing or replacing the local CalDAV generation %#',
  async (revision) => {
    const original = crypto.randomUUID()
    await db.caldavEpoch.put({ id: 'current', revision: original })
    await target.caldavEpoch.put({ id: 'current', revision })
    expect(new TextDecoder().decode((await run()).bytes)).not.toContain(original)
    await restore()
    expect((await target.caldavEpoch.get('current'))?.revision).toBe(revision)
    expect(await target.sessions.get(id)).toBeDefined()
  },
)

it.each(['active', 'pending'] as const)(
  'blocks restoring new content under a %s dashboard permission',
  async (state) => {
    const generation = crypto.randomUUID()
    const id = 'current'
    await target.dashboard.put(
      state === 'active'
        ? { id, generation, state, origin: 'https://example.invalid', tasks: true, recap: false }
        : { id, generation, state },
    )
    await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
    expect(await target.sessions.count()).toBe(0)
    expect((await target.dashboard.get(id))?.generation).toBe(generation)
  },
)
it('never restores widget grants and invalidates older approval screens', async () => {
  const generation = crypto.randomUUID()
  await db.dashboard.put({
    id: 'current',
    state: 'active',
    generation,
    origin: 'https://example.invalid',
    tasks: true,
    recap: false,
  })
  const previous = crypto.randomUUID()
  await target.dashboard.put({ id: 'current', state: 'off', generation: previous })
  const { bytes } = await run()
  expect(new TextDecoder().decode(bytes)).not.toContain(generation)
  await restore()
  const current = await target.dashboard.get('current')
  expect(current?.state).toBe('off')
  expect(current?.generation).not.toBe(previous)
  expect(current?.generation).not.toBe(generation)
})

it('excludes daily permission and blocks restore until revoked', async () => {
  const generation = crypto.randomUUID()
  const row = {
    id: 'current' as const,
    generation,
    grant: { revision: crypto.randomUUID(), target: 'a'.repeat(64), accounts: [{ id: 'acct_demo', network: 'email' }] },
    last: null,
  }
  await db.cheslyDaily.put(row)
  expect(new TextDecoder().decode((await run()).bytes)).not.toContain(generation)
  await target.cheslyDaily.put(row)
  await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
  await target.cheslyDaily.put({ ...row, grant: null })
  await restore()
  expect((await target.cheslyDaily.get('current'))?.generation).not.toBe(generation)
})

it('excludes digest permission and preserves only local cooldown on restore after revoke', async () => {
  const generation = crypto.randomUUID()
  const row = {
    id: 'current' as const,
    generation,
    grant: {
      service: crypto.randomUUID(),
      zone: 'UTC',
      revision: crypto.randomUUID(),
      target: 'a'.repeat(64),
      accounts: [{ id: 'acct_demo', network: 'email' }],
    },
    last: { id: crypto.randomUUID(), cutoff: Date.now(), day: '2026-12-20', outcome: 'reserved' as const },
  }
  await db.cheslyDigest.put(row)
  const snapshot = new TextDecoder().decode((await run()).bytes)
  expect(snapshot).not.toContain(generation)
  expect(snapshot).not.toContain(row.last.id)
  await target.cheslyDigest.put(row)
  await expect(restore()).rejects.toMatchObject({ reason: 'unavailable' })
  const last = { ...row.last, id: crypto.randomUUID() }
  await target.cheslyDigest.put({ ...row, grant: null, last })
  await restore()
  expect(await target.cheslyDigest.get('current')).toMatchObject({
    generation: expect.not.stringMatching(generation),
    grant: null,
    last,
  })
})
