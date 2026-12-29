import 'fake-indexeddb/auto'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { sendGithubNote as deliver } from '../src/github-vault'
import { vaultFilename, vaultMarkdown } from '../src/vault'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const token = ['github', 'pat', 'fixture'.repeat(10)].join('_')
const account = { login: 'example-person', id: 123, type: 'User' }
const destination = { owner: account.login, ownerId: 123, repo: 'example-vault', repoId: 456, branch: 'main' }
const repo = {
  owner: account,
  id: 456,
  name: destination.repo,
  private: true,
  visibility: 'private',
  archived: false,
  disabled: false,
  fork: false,
  default_branch: 'main',
  permissions: { push: true },
}
const note = {
  id: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  created: 100,
  speech: '架空の会話',
  incomplete: false,
}
const root = 'https://api.github.com/repos/example-person/example-vault'
const path = vaultFilename(note)
const body = vaultMarkdown(note, settings)!
const sha = createHash('sha1')
  .update('blob ' + Buffer.byteLength(body) + '\0')
  .update(body)
  .digest('hex')
const receipt = { content: { path, sha, size: new TextEncoder().encode(body).length, type: 'file' } }
let db: AppDB
let controller: AbortController
let replies: Record<string, () => Response | Promise<Response>>
const request = vi.fn(async (url: string, _options: RequestInit) => replies[url]!())
function sendGithubNote(input: Parameters<typeof deliver>[0]) {
  const github = {
    apiKey: input.token,
    destination: input.destination,
    actionsDisabledFor: input.destination,
    revision: crypto.randomUUID(),
  }
  return deliver({ ...input, settings: { ...input.settings, github } })
}
function send() {
  return sendGithubNote({
    actionsDisabledFor: destination,
    db,
    settings,
    token,
    destination,
    note,
    signal: controller.signal,
    active: () => true,
  })
}
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.vault.add(note)
  controller = new AbortController()
  replies = {
    'https://api.github.com/user': () => Response.json(account),
    [root]: () => Response.json(repo),
    [root + '/collaborators?per_page=2']: () => Response.json([account]),
    [root + '/branches/main']: () => Response.json({ name: 'main' }),
    [root + '/contents/' + path]: () => Response.json(receipt, { status: 201 }),
  }
  request.mockClear()
  vi.stubGlobal('fetch', request)
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await db.delete()
})
const writes = () => request.mock.calls.filter(([, init]) => init.method === 'PUT')
it('creates exactly one literal microphone note without a replacement SHA', async () => {
  expect(await send()).toBe('created')
  expect(writes()).toHaveLength(1)
  const [url, init] = writes()[0]!
  expect(url).toBe(root + '/contents/' + path)
  const json = JSON.parse(String(init.body))
  expect(Object.keys(json).sort()).toEqual(['branch', 'content', 'message'])
  expect(json.branch).toBe('main')
  expect(new TextDecoder().decode(Uint8Array.from(atob(json.content), (c) => c.charCodeAt(0)))).toBe(body)
  for (const [address, options] of request.mock.calls) {
    expect(address.startsWith('https://api.github.com/')).toBe(true)
    expect(address + String(options.body)).not.toContain(token)
    expect(options).toMatchObject({
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    })
    expect(new Headers(options.headers).get('Authorization')).toBe('Bearer ' + token)
  }
})
it.each([
  { private: false },
  { visibility: 'public' },
  { fork: true },
  { archived: true },
  { disabled: true },
  { permissions: { push: false } },
  { owner: { ...account, type: 'Organization' } },
  { id: 457 },
  { name: 'renamed' },
  { default_branch: 'replacement' },
])('does not write after a repository change %o', async (change) => {
  replies[root] = () => Response.json({ ...repo, ...change })
  await send()
  expect(writes()).toHaveLength(0)
})
it.each(['shared', 'wrong-user', 'deleted', 'cancel'] as const)('refuses %s before sending', async (kind) => {
  if (kind === 'shared')
    replies[root + '/collaborators?per_page=2'] = () => Response.json([account, { ...account, id: 333 }])
  if (kind === 'wrong-user') replies['https://api.github.com/user'] = () => Response.json({ ...account, id: 333 })
  replies[root] = async () => {
    if (kind === 'deleted') await db.vault.delete(note.id)
    if (kind === 'cancel') controller.abort()
    return Response.json(repo)
  }
  await send()
  expect(writes()).toHaveLength(0)
})
it.each([
  ['external-abort', 'unknown'],
  ['invalid', 'unknown'],
  ['conflict', 'conflict'],
  ['access', 'access'],
  ['rate', 'rate'],
  ['redirect', 'unknown'],
  ['mismatch', 'unknown'],
  ['failed', 'unknown'],
] as const)('does not retry a write after %s', async (kind, expected) => {
  replies[root + '/contents/' + path] = () => {
    if (kind === 'external-abort') controller.abort()
    if (kind === 'failed') throw Error(token)
    if (kind === 'redirect') return Response.redirect('https://example.invalid/')
    if (kind === 'mismatch')
      return Response.json({ content: { ...receipt.content, path: 'elsewhere.md' } }, { status: 201 })
    return new Response(token, {
      status:
        kind === 'invalid' ? 201 : kind === 'rate' ? 429 : kind === 'conflict' ? 422 : kind === 'access' ? 401 : 500,
    })
  }
  expect(await send()).toBe(expected)
  expect(writes()).toHaveLength(1)
})
it.each(['../other', '..', '.', '/', 'name?path', 'name%2f', 'name#test', 'name\n', 'x:443'])(
  'rejects unsafe destination %s',
  async (repo) => {
    expect(
      await sendGithubNote({
        actionsDisabledFor: destination,
        db,
        settings,
        token,
        destination: { ...destination, repo },
        note,
        signal: controller.signal,
        active: () => true,
      }),
    ).toBe('unsafe')
    expect(request).not.toHaveBeenCalled()
  },
)
it.each(['import', 'token', 'private', 'inactive', 'wrong-token'] as const)('no requests for %s', async (kind) => {
  const input = {
    db,
    settings: { ...settings, privateMode: kind === 'private' },
    token: kind === 'wrong-token' ? 'alternate' : token,
    destination,
    note:
      kind === 'import'
        ? { ...note, source: 'markdown' as const, sessionId: 'markdown:' + note.id, position: 1 }
        : kind === 'token'
          ? { ...note, speech: token }
          : note,
    signal: controller.signal,
    active: () => kind !== 'inactive',
  }
  await db.vault.put(input.note)
  expect(await sendGithubNote({ ...input, actionsDisabledFor: destination })).not.toBe('created')
  expect(request).not.toHaveBeenCalled()
})
it.each([
  'ok',
  'private',
  'foreign',
  'uninitialized',
  'renamed',
  'paged',
  'unsafeBranch',
  'noAccess',
  'group',
  'aborted',
] as const)('inspects personal repository %s', async (kind) => {
  const { inspectGithub } = await import('../src/github-vault')
  if (kind === 'foreign') replies[root] = () => Response.json({ ...repo, owner: { ...account, id: 555 } })
  if (kind === 'group') replies[root] = () => Response.json({ ...repo, owner: { ...account, type: 'Organization' } })
  if (kind === 'unsafeBranch') replies[root] = () => Response.json({ ...repo, default_branch: '../outside' })
  if (kind === 'uninitialized') replies[root + '/branches/main'] = () => new Response(null, { status: 404 })
  if (kind === 'renamed') replies[root + '/branches/main'] = () => Response.json({ name: 'other' })
  if (kind === 'paged')
    replies[root + '/collaborators?per_page=2'] = () =>
      Response.json([account], { headers: { Link: '<https://example.invalid>; rel="next"' } })
  if (kind === 'noAccess') replies['https://api.github.com/user'] = () => new Response(token, { status: 401 })
  if (kind === 'aborted') controller.abort()
  const result = await inspectGithub(
    {
      settings: { ...settings, privateMode: kind === 'private' },
      token,
      signal: controller.signal,
      active: () => true,
    },
    account.login,
    repo.name,
  )
  if (kind === 'ok') expect(result).toEqual({ ok: true, destination })
  else expect(result.ok).toBe(false)
  expect(writes()).toHaveLength(0)
  expect(JSON.stringify(result)).not.toContain(token)
  if (kind === 'private' || kind === 'aborted') expect(request).not.toHaveBeenCalled()
})

it('does not confirm different contents with the same size and path', async () => {
  replies[root + '/contents/' + path] = () =>
    Response.json({ content: { ...receipt.content, sha: '0'.repeat(40) } }, { status: 201 })
  expect(await send()).toBe('unknown')
  expect(writes()).toHaveLength(1)
})
it.each([
  'stale',
  'private',
  'changedOwnerId',
  'staleBranch',
  'changedNote',
  'hidden',
  'oversize',
  'malformed',
  'before-dispatch',
] as const)('checks the last authorization before a write %s', async (kind) => {
  let live = true
  const access = { ...settings }
  replies[root] = async () => {
    if (kind === 'changedNote') await db.vault.update(note.id, { speech: '訂正後' })
    if (kind === 'hidden') live = false
    if (kind === 'private') access.privateMode = true
    if (kind === 'malformed') return new Response('{')
    if (kind === 'oversize') return Response.json({ ...repo, description: 'x'.repeat(524288) })
    if (kind === 'before-dispatch') controller.abort()
    return Response.json(repo)
  }
  if (kind === 'staleBranch') replies[root + '/branches/main'] = () => Response.json({ name: 'new' })
  const target = { ...destination }
  if (kind === 'stale') target.repoId++
  if (kind === 'changedOwnerId') target.ownerId++
  access.github = { apiKey: token, destination: target, actionsDisabledFor: target, revision: crypto.randomUUID() }
  const outcome = await deliver({
    actionsDisabledFor: target,
    db,
    settings: access,
    token,
    destination: target,
    note,
    signal: controller.signal,
    active: () => live,
  })
  expect(outcome).not.toBe('created')
  expect(writes()).toHaveLength(0)
})

it('reserves GitHub outside all recognition, generation, agent and search endpoints', async () => {
  const { GITHUB_ORIGIN, WHITELIST, SEARXNG_ORIGINS, allowedSearx, AGENT_ORIGINS, agentBases, isAllowedOrigin } =
    await import('../src/providers')
  expect(WHITELIST).toContain(GITHUB_ORIGIN)
  for (const kind of ['llm', 'stt'] as const) expect(isAllowedOrigin(GITHUB_ORIGIN, kind)).toBe(false)
  vi.stubGlobal('origin', 'https://app.invalid')
  const search = SEARXNG_ORIGINS as Set<string>
  const models = AGENT_ORIGINS.model as Set<string>
  try {
    search.add(GITHUB_ORIGIN)
    expect(allowedSearx(GITHUB_ORIGIN)).toBe(false)
    search.delete(GITHUB_ORIGIN)
    models.add(GITHUB_ORIGIN)
    expect(agentBases('model')).not.toContain(GITHUB_ORIGIN + '/v1')
  } finally {
    search.delete(GITHUB_ORIGIN)
    models.delete(GITHUB_ORIGIN)
  }
})
it.each(['owner', 'repo', 'branch'] as const)('never puts an unrelated credential in a %s URL', async (field) => {
  const other = 'sk-' + 'sample'.repeat(4)
  const outcome = await sendGithubNote({
    actionsDisabledFor: { ...destination, [field]: other },
    db,
    settings,
    token,
    destination: { ...destination, [field]: other },
    note,
    signal: controller.signal,
    active: () => true,
  })
  expect(outcome).toBe('unsafe')
  expect(request).not.toHaveBeenCalled()
})
it('does not send another service key embedded in the supplied token', async () => {
  const { inspectGithub } = await import('../src/github-vault')
  const other = 'fixture'.repeat(6)
  const connected = {
    ...settings,
    search: { ...settings.search, tavily: { ...settings.search.tavily, apiKey: other } },
  }
  const access = { token, settings: connected, signal: controller.signal, active: () => true }
  expect((await inspectGithub(access, account.login, repo.name)).ok).toBe(false)
  expect(await sendGithubNote({ actionsDisabledFor: destination, ...access, db, destination, note })).toBe('unsafe')
  expect(request).not.toHaveBeenCalled()
})
it('rejects its own token interspersed with braille blank and spaces', async () => {
  const hidden = { ...note, speech: token.match(/.{1,16}/gu)!.join(' ⠀ ') }
  await db.vault.put(hidden)
  expect(
    await sendGithubNote({
      actionsDisabledFor: destination,
      db,
      settings,
      token,
      destination,
      note: hidden,
      signal: controller.signal,
      active: () => true,
    }),
  ).toBe('unsafe')
  expect(request).not.toHaveBeenCalled()
})
it.each(['before', 'during'] as const)('stops on the internal deadline %s PUT', async (when) => {
  const deadline = new AbortController()
  const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  try {
    replies[when === 'before' ? root : root + '/contents/' + path] = () => {
      deadline.abort(new DOMException('', 'TimeoutError'))
      return new Promise<Response>(() => {})
    }
    expect(await send()).toBe(when === 'before' ? 'unavailable' : 'unknown')
    expect(timer).toHaveBeenCalledWith(30000)
    expect(controller.signal.aborted).toBe(false)
    expect(writes()).toHaveLength(when === 'before' ? 0 : 1)
  } finally {
    timer.mockRestore()
  }
})
it('cancels on a deletion reservation without removal of the note', async () => {
  replies[root] = async () => {
    await db.deletion.add({ scope: 'all', id: crypto.randomUUID() })
    return Response.json(repo)
  }
  expect(await send()).toBe('cancelled')
  expect(await db.vault.count()).toBe(1)
  expect(writes()).toHaveLength(0)
})
it.each(['missing', 'repo', 'owner', 'branch', 'repoId', 'ownerId'] as const)(
  'rejects missing or stale Actions confirmation %s before delivery',
  async (field) => {
    const { inspectGithub } = await import('../src/github-vault')
    const access = { settings, token, signal: controller.signal, active: () => true }
    const result = await inspectGithub(access, account.login, repo.name)
    if (!result.ok) throw Error()
    request.mockClear()
    const confirmation = { ...result.destination }
    if (field === 'repoId' || field === 'ownerId') confirmation[field]++
    else if (field !== 'missing') confirmation[field] = 'other'
    const input = {
      ...access,
      db,
      note,
      destination: result.destination,
      ...(field === 'missing' ? {} : { actionsDisabledFor: confirmation }),
    }
    expect(await sendGithubNote(input as Parameters<typeof sendGithubNote>[0])).toBe('unsafe')
    expect(request).not.toHaveBeenCalled()
  },
)

it.each([false, true])(
  'blocks unstored CalDAV credentials pasted into a PAT before any request (encoded=%s)',
  async (encoded) => {
    const { inspectGithub } = await import('../src/github-vault')
    const raw = 'g2cal_' + 'A'.repeat(43)
    const mixed = ['github', 'pat', encoded ? btoa('g2:' + raw).replace(/=+$/, '') : raw].join('_')
    const access = { token: mixed, settings, signal: controller.signal, active: () => true }
    expect((await inspectGithub(access, account.login, repo.name)).ok).toBe(false)
    expect(request).not.toHaveBeenCalled()
    expect(await sendGithubNote({ actionsDisabledFor: destination, ...access, db, destination, note })).toBe('unsafe')
    expect(request).not.toHaveBeenCalled()
  },
)
