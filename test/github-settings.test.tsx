// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { projectPreferences } from '../src/backup-preferences'
import { containsStoredKey, credentialFor, loadSettings, redact, saveSettings, withoutKeys } from '../src/config'
import { inspectGithub, sendGithubNote } from '../src/github-vault'
import { $, byText, click, configured, harness, input, ion, memStore, settle, top } from './helpers/ui'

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
async function open(settings = configured()) {
  const h = await harness(settings)
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-vault"]'))
  return h
}
it.each(['confirm', 'cancel', 'covered', 'denied', 'late', 'changed', 'withdraw', 'replaced'] as const)(
  'GitHub settings %s',
  async (kind) => {
    const h = await open()
    let resume!: () => void
    const waiting = new Promise<void>((resolve) => {
      resume = resolve
    })
    const network = vi.fn(async (url: string, _init: RequestInit) => {
      if (kind === 'late') await waiting
      if (kind === 'denied') return new Response(token, { status: 403 })
      return Response.json(
        url.endsWith('/user')
          ? owner
          : url.includes('/collaborators')
            ? [owner]
            : url.includes('/branches/')
              ? { name: 'main' }
              : repo,
      )
    })
    vi.stubGlobal('fetch', network)
    await click(button('GitHubの接続設定'))
    await input($('[data-github=owner]'), owner.login)
    await input($('[data-github=repo]'), repo.name)
    expect($('[data-github=token]').getAttribute('type')).toBe('password')
    await input($('[data-github=token]'), token)
    await click(button('GitHubへの接続を確認'))
    expect((await loadSettings(h.kv)).github).toBeNull()
    if (kind === 'late') {
      top().dispatchEvent(new Event('ionViewWillLeave'))
      resume()
      await settle()
      expect(network).toHaveBeenCalledOnce()
      expect(top().textContent).not.toContain('確認して接続設定を保存')
    } else if (kind === 'denied') {
      await vi.waitFor(() => expect(top().textContent).toContain('接続を確認できません'))
    } else {
      await vi.waitFor(() => button('確認して接続設定を保存'))
      expect(top().textContent).toContain(owner.login + '/' + repo.name)
      expect(top().querySelector('[data-github=token]')).toBeNull()
      await ion($('[data-github=scope]'), 'ionChange', { checked: true })
      if (kind === 'replaced') {
        await ion($('[data-github=actions]'), 'ionChange', { checked: true })
        network.mockImplementation(async (url) =>
          Response.json(
            url.endsWith('/user') ? owner : url.includes('/collaborators') ? [owner] : { ...repo, id: 333 },
          ),
        )
        await click(button('確認して接続設定を保存'))
        await vi.waitFor(() => expect(top().textContent).toContain('保存先を再確認できませんでした'))
        expect($('[data-github=token]').getAttribute('value')).toBeNull()
      }
      if (kind === 'confirm') {
        expect(button('確認して接続設定を保存').hasAttribute('disabled')).toBe(true)
        await ion($('[data-github=actions]'), 'ionChange', { checked: true })
        await click(button('確認して接続設定を保存'))
      }
      if (kind === 'withdraw') {
        const field = $('[data-github=actions]')
        await ion(field, 'ionChange', { checked: true })
        expect(button('確認して接続設定を保存').hasAttribute('disabled')).toBe(false)
        await ion(field, 'ionChange', { checked: false })
        expect(button('確認して接続設定を保存').hasAttribute('disabled')).toBe(true)
        await click(button('キャンセル'))
      }
      if (kind === 'cancel') await click(button('キャンセル'))
      if (kind === 'covered') top().dispatchEvent(new Event('ionViewWillLeave'))
      if (kind === 'changed') await h.store.update((s) => ({ ...s, privateMode: true }))
      await settle()
      expect(top().textContent).not.toContain('確認して接続設定を保存')
    }
    expect(top().textContent).not.toContain(token)
    const saved = (await loadSettings(h.kv)).github
    if (kind === 'confirm') expect(saved).toMatchObject({ destination, actionsDisabledFor: destination })
    else expect(saved).toBeNull()
    for (const [url, init] of network.mock.calls) {
      expect(url).not.toContain(token)
      expect(init.method).toBe('GET')
    }
  },
)
it.each([true, false])('disconnects offline, private %s', async (privateMode) => {
  const h = await open(configured({ github, privateMode }))
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  if (privateMode) expect(top().textContent).not.toContain(repo.name)
  await click(button('GitHubの接続を解除する'))
  await click(button('接続設定を削除'))
  expect((await loadSettings(h.kv)).github).toBeNull()
  expect(network).not.toHaveBeenCalled()
})
it('keeps the token out of exports, logs and other providers', async () => {
  const settings = configured({ github })
  const kv = memStore()
  await saveSettings(kv, settings)
  expect((await loadSettings(kv)).github).toEqual(github)
  expect(containsStoredKey(token, settings)).toBe(true)
  expect(redact(token, settings)).toBe('***')
  const serialized = JSON.stringify([withoutKeys(settings), projectPreferences(settings, [])])
  for (const value of [token, repo.name, github.revision]) expect(serialized).not.toContain(value)
  const endpoint = { ...settings.llmProviders[0]!.endpoint, apiKey: token }
  expect(credentialFor(endpoint)).toBeNull()
  const other = { ...settings, search: { ...settings.search, tavily: { ...settings.search.tavily, apiKey: token } } }
  await expect(saveSettings(kv, other)).rejects.toThrow()
})
it.each(['repoId', 'ownerId', 'repo', 'owner', 'branch'] as const)(
  'refuses an Actions confirmation for a different %s',
  async (field) => {
    const settings = configured({ github })
    const kv = memStore()
    await saveSettings(kv, settings)
    const next = { ...destination }
    if (field === 'ownerId' || field === 'repoId') next[field]++
    else next[field] = 'new'
    await expect(saveSettings(kv, { ...settings, github: { ...github, destination: next } })).rejects.toThrow()
    expect((await loadSettings(kv)).github).toEqual(github)
  },
)
it('cannot reuse a stored token with a different GitHub destination', async () => {
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  const result = await inspectGithub(
    { settings: configured({ github }), token, signal: new AbortController().signal, active: () => true },
    owner.login,
    'other',
  )
  expect(result.ok).toBe(false)
  expect(network).not.toHaveBeenCalled()
})
it.each(['repo', 'token', 'disconnected'] as const)('refuses stale delivery credentials (%s)', async (kind) => {
  const { db } = await harness(configured({ github }))
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  const note = {
    id: crypto.randomUUID(),
    created: 1,
    speech: '架空のノート',
    sessionId: crypto.randomUUID(),
    incomplete: false,
  }
  await db.vault.add(note)
  const target = kind === 'repo' ? { ...destination, repo: 'other' } : destination
  const result = await sendGithubNote({
    db,
    settings: configured({ github: kind === 'disconnected' ? null : github }),
    token: kind === 'token' ? token + 'x' : token,
    destination: target,
    actionsDisabledFor: target,
    note,
    signal: new AbortController().signal,
    active: () => true,
  })
  expect(result).toBe('unsafe')
  expect(network).not.toHaveBeenCalled()
})
it('offers no false cancellation once local disconnect has been dispatched', async () => {
  const h = await open(configured({ github }))
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  const write = h.kv.set.bind(h.kv)
  const pending = vi.spyOn(h.kv, 'set').mockImplementationOnce(async (k, v) => {
    await wait
    return write(k, v)
  })
  await click(button('GitHubの接続を解除する'))
  await click(button('接続設定を削除'))
  try {
    await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce())
    expect(button('キャンセル').hasAttribute('disabled')).toBe(true)
    expect(top().textContent).toContain('更新中')
    top().dispatchEvent(new Event('ionViewWillLeave'))
  } finally {
    release()
  }
  await vi.waitFor(() => expect(h.store.get().settings.github).toBeNull())
  expect((await loadSettings(h.kv)).github).toBeNull()
})
it('keeps the connected state when local disconnect fails', async () => {
  const h = await open(configured({ github }))
  vi.spyOn(h.kv, 'set').mockResolvedValueOnce(false)
  await click(button('GitHubの接続を解除する'))
  await click(button('接続設定を削除'))
  await vi.waitFor(() => expect(top().textContent).toContain('接続設定を更新できませんでした'))
  expect((await loadSettings(h.kv)).github).toEqual(github)
  expect(h.store.get().settings.github).toEqual(github)
  expect(button('キャンセル').hasAttribute('disabled')).toBe(false)
})
it('rejects connection data injected into portable preferences', async () => {
  const { readPreferences } = await import('../src/backup-preferences')
  const clean = configured()
  const portable = projectPreferences(configured({ github }), [])
  expect(() => readPreferences({ ...portable, github }, clean)).toThrow()
  expect(() => readPreferences({ ...portable, token }, clean)).toThrow()
  expect(readPreferences(portable, clean).portable).not.toHaveProperty('github')
})
it('requires dedicated scope and expiry confirmation as well as Actions', async () => {
  const h = await open()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      Response.json(
        url.endsWith('/user')
          ? owner
          : url.includes('/collaborators')
            ? [owner]
            : url.includes('/branches/')
              ? { name: 'main' }
              : repo,
      ),
    ),
  )
  await click(button('GitHubの接続設定'))
  await input($('[data-github=owner]'), owner.login)
  await input($('[data-github=repo]'), repo.name)
  await input($('[data-github=token]'), token)
  await click(button('GitHubへの接続を確認'))
  await vi.waitFor(() => button('確認して接続設定を保存'))
  await ion($('[data-github=actions]'), 'ionChange', { checked: true })
  const save = () => button('確認して接続設定を保存')
  expect(save().hasAttribute('disabled')).toBe(true)
  for (const selector of ['[data-github=scope]', '[data-github=actions]']) {
    const label = $(selector).querySelector('span')
    expect(label?.style.whiteSpace).toBe('normal')
    expect(label?.style.overflowWrap).toBe('anywhere')
    expect(label?.style.display).toBe('block')
    expect(label?.textContent).toBe($(selector).textContent)
  }
  const scope = $('[data-github=scope]')
  await ion(scope, 'ionChange', { checked: true })
  expect(save().hasAttribute('disabled')).toBe(false)
  await ion(scope, 'ionChange', { checked: false })
  expect(save().hasAttribute('disabled')).toBe(true)
  expect((await loadSettings(h.kv)).github).toBeNull()
})
