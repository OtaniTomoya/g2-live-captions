// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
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
async function open(settings = configured()) {
  const h = await harness(settings)
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-vault"]'))
  return h
}

import { createHash } from 'node:crypto'
import { vaultFilename, vaultMarkdown } from '../src/vault'

it.each([
  'superseded',
  'interrupted',
  'created',
  'unknown',
  'conflict',
  'cancel',
  'covered',
  'double',
  'disconnect',
  'reverted',
  'import',
  'private',
  'unchecked',
] as const)('manual GitHub delivery %s', async (kind) => {
  const settings = configured({ github, privateMode: kind === 'private' })
  const h = await open(settings)
  const id = crypto.randomUUID()
  const note = {
    id,
    sessionId: crypto.randomUUID(),
    speech: '架空の合意事項',
    incomplete: false,
    created: 100,
    ...(kind === 'import' ? { source: 'markdown' as const, position: 1, sessionId: 'markdown:' + id } : {}),
  }
  await h.db.vault.add(note)
  let resume = () => {}
  const wait = new Promise<void>((resolve) => {
    resume = resolve
  })
  const network = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === 'PUT') {
      if (kind === 'interrupted') await wait
      if (kind === 'unknown') throw Error(token)
      if (kind === 'conflict') return new Response(token, { status: 409 })
      const bytes = Buffer.from(JSON.parse(String(init.body)).content, 'base64')
      const sha = createHash('sha1')
        .update('blob ' + bytes.length + '\0')
        .update(bytes)
        .digest('hex')
      return Response.json(
        { content: { path: vaultFilename(note), type: 'file', size: bytes.length, sha } },
        { status: 201 },
      )
    }
    if (kind === 'superseded' && url.includes('/collaborators')) {
      await h.db.vault.update(id, {
        github: { attempt: crypto.randomUUID(), revision: github.revision, started: Date.now(), status: 'pending' },
      })
    }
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
  if (kind === 'private') {
    expect(top().textContent).not.toContain('保管庫を開く')
    expect(network).not.toHaveBeenCalled()
    return
  }
  await click(button('保管庫を開く'))
  await vi.waitFor(() => button('ZIPを作成'))
  await click(
    [...top().querySelectorAll('ion-item')].find((el) => el.textContent?.includes(note.speech)) as HTMLElement,
  )
  if (kind === 'import') {
    expect(top().textContent).not.toContain('GitHubへの送信内容を確認')
    expect(network).not.toHaveBeenCalled()
    return
  }
  await click(button('GitHubへの送信内容を確認'))
  expect(top().textContent).toContain(vaultFilename(note))
  expect(top().textContent).toContain(vaultMarkdown(note, settings))
  expect(top().textContent).toContain(owner.login + '/' + repo.name)
  expect(network).not.toHaveBeenCalled()
  const send = button('この1件をGitHubに送る')
  expect(send.hasAttribute('disabled')).toBe(true)
  if (kind !== 'unchecked') await ion($('[data-github=send]'), 'ionChange', { checked: true })
  if (kind === 'reverted') {
    await h.db.vault.update(id, { speech: '一時的な変更' })
    await vi.waitFor(() => expect(top().textContent).toContain('ノートが変わりました'))
    await h.db.vault.update(id, { speech: note.speech })
    await settle()
    await click(send)
    expect(network).not.toHaveBeenCalled()
    return
  }
  if (kind === 'cancel') await click(button('一覧に戻る'))
  if (kind === 'disconnect') await h.store.update((s) => ({ ...s, github: null }))
  if (kind === 'covered') top().dispatchEvent(new Event('ionViewWillLeave'))
  if (['unchecked', 'disconnect', 'covered', 'cancel'].includes(kind)) {
    await click(send)
    expect(network).not.toHaveBeenCalled()
    return
  }
  send.click()
  if (kind === 'superseded') {
    await vi.waitFor(() => expect(top().textContent).toContain('送信結果が未確認'))
    expect(network.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(false)
    expect((await h.db.vault.get(id))?.github?.status).toBe('pending')
    return
  }
  if (kind === 'interrupted') {
    await vi.waitFor(() => expect(network.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(true))
    top().dispatchEvent(new Event('ionViewWillLeave'))
    await vi.waitFor(async () => expect((await h.db.vault.get(id))?.github?.status).toBe('unknown'))
    resume()
    await h.store.update((s) => ({ ...s, github: null }))
    await vi.waitFor(() => button('保管庫を開く'))
    await click(button('保管庫を開く'))
    await vi.waitFor(() => button('ZIPを作成'))
    await click(
      [...top().querySelectorAll('ion-item')].find((el) => el.textContent?.includes(note.speech)) as HTMLElement,
    )
    expect(top().textContent).toContain('以前のGitHub接続')
    expect(top().textContent).toContain('未確認')
    expect(top().textContent).toContain(vaultFilename(note))
    expect(network.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(1)
    return
  }
  if (kind === 'double') send.click()
  const status = kind === 'double' ? 'created' : kind
  await vi.waitFor(async () => expect((await h.db.vault.get(id))?.github?.status).toBe(status))
  await vi.waitFor(() =>
    expect(top().textContent).toContain(
      status === 'created' ? '保存しました' : status === 'unknown' ? '未確認' : '競合',
    ),
  )
  expect(network.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(1)
  expect(top().textContent).not.toContain(token)
})
