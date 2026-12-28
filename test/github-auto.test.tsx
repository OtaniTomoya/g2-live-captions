// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { saveSettings } from '../src/config'
import { $, byText, click, configured, harness, ion, settle, top } from './helpers/ui'

const owner = { login: 'sample-person', type: 'User', id: 111 }
const repo = {
  name: 'sample-notes',
  id: 222,
  owner,
  private: true,
  visibility: 'private',
  fork: false,
  archived: false,
  disabled: false,
  permissions: { push: true },
  default_branch: 'main',
}
const token = ['github', 'pat', 'sample'.repeat(10)].join('_')
const destination = {
  owner: owner.login,
  ownerId: owner.id,
  repo: repo.name,
  repoId: repo.id,
  branch: repo.default_branch,
}
const github = { apiKey: token, revision: crypto.randomUUID(), destination, actionsDisabledFor: { ...destination } }
const button = (s: string) => byText(s, 'ion-button')
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
it.each(['approve', 'covered', 'cancel', 'unchecked', 'changed', 'stale', 'disconnect', 'duplicate'] as const)(
  'GitHub automatic control %s',
  async (kind) => {
    const { store, db, env, kv } = await harness(configured({ github }))
    const mode = store.get().modes.find((m) => !m.noSave)!
    await store.saveMode({ ...mode, vaultAuto: { mode: mode.id, consent: crypto.randomUUID() } })
    if (kind === 'duplicate') {
      const other = store.get().modes.find((m) => m.id !== mode.id)!
      await store.saveMode({ ...other, name: mode.name })
    }
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-vault"]'))
    if (kind === 'duplicate') {
      await vi.waitFor(() => expect(top().textContent).toContain('区別できません'))
      expect(top().textContent).not.toContain('GitHub自動送信の確認へ')
      return
    }
    await vi.waitFor(() => button('GitHub自動送信の確認へ'))
    await click(button('GitHub自動送信の確認へ'))
    const submit = button('GitHub自動送信を許可')
    expect(submit.hasAttribute('disabled')).toBe(true)
    expect(top().textContent).toContain('Webhook、デプロイキー')
    if (kind === 'stale') await saveSettings(kv, { ...store.get().settings, github: null })
    expect(top().textContent).toContain(mode.name)
    expect(top().textContent).toContain(owner.login + '/' + repo.name)
    if (kind !== 'unchecked') await ion($('[data-github=automatic]'), 'ionChange', { checked: true })
    if (kind === 'covered') top().dispatchEvent(new Event('ionViewWillLeave'))
    if (kind === 'changed') await store.update((s) => ({ ...s, github: null }))
    if (kind === 'cancel') await click(button('キャンセル'))
    await click(submit)
    if (kind === 'approve' || kind === 'disconnect') {
      await vi.waitFor(() => button('GitHub自動送信の解除へ'))
      expect((await db.githubGrants.get(mode.id))?.connection).toBe(github.revision)
      if (kind === 'disconnect') {
        await store.update((s) => ({ ...s, github: null }))
        expect(await db.githubGrants.count()).toBe(0)
        return
      }
      await click(button('GitHub自動送信の解除へ'))
      await click(button('GitHub自動送信を解除'))
      await vi.waitFor(() => button('GitHub自動送信の確認へ'))
    }
    expect(await db.githubGrants.count()).toBe(0)
    expect(network).not.toHaveBeenCalled()
  },
)

import { SessionDetailPage } from '../src/ui/sessions'
import { session } from './helpers/lifecycle'

it.each([
  ['unsafe', '非公開設定や共有状況'],
  ['access', 'トークンと権限'],
  ['revokeFailed', '解除を確認できません'],
] as const)('explains automatic delivery status %s', async (githubOutcome, label) => {
  const h = await harness(configured({ github }))
  const id = crypto.randomUUID()
  await h.db.sessions.add({ ...session(id), endedAt: 100, vaultOutcome: 'saved', githubOutcome })
  await h.db.segments.add({ sessionId: id, at: 1, text: '架空の会話', speaker: 'other' })
  h.env.nav.push(<SessionDetailPage id={id} exportOnly />)
  await vi.waitFor(() => expect(top().textContent).toContain(label))
  expect(top().textContent).not.toContain(token)
})

import { authorizeGithub } from '../src/github-grants'

it('blocks approval during disconnect even when another view restores the old settings', async () => {
  const { store, db, kv } = await harness(configured({ github }))
  const initial = store.get().modes.find((m) => !m.noSave)!
  await store.saveMode({ ...initial, vaultAuto: { mode: initial.id, consent: crypto.randomUUID() } })
  const mode = (await db.modes.get(initial.id))!
  const stale = { settings: store.get().settings, active: () => true }
  await authorizeGithub(db, mode, undefined, stale)
  const write = kv.set.bind(kv)
  let raced = false
  vi.spyOn(kv, 'set').mockImplementationOnce(async (key, value) => {
    expect(await db.githubGrants.count()).toBe(0)
    expect(await store.verifyGithub(stale.settings)).toBe(true)
    await expect(authorizeGithub(db, mode, undefined, stale)).rejects.toThrow()
    raced = true
    return write(key, value)
  })
  await store.update((s) => ({ ...s, github: null }))
  expect(raced).toBe(true)
  await saveSettings(kv, stale.settings)
  await expect(authorizeGithub(db, mode, undefined, stale)).rejects.toThrow()
  const fresh = { ...github, revision: crypto.randomUUID() }
  await store.update((s) => ({ ...s, github: fresh }))
  await authorizeGithub(db, mode, undefined, { ...stale, settings: store.get().settings })
  expect((await db.githubGrants.get(mode.id))?.connection).toBe(fresh.revision)
})
