import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { deliverDrive } from '../src/drive-delivery'

const marker = crypto.randomUUID()
const token = 'synthetic-token'
const id = 'file_1'
const base = {
  database: 'drive-test',
  settings: SettingsSchema.parse(DEFAULT_SETTINGS),
  marker,
  token,
  signal: new AbortController().signal,
  active: () => true,
  current: async () => true,
  outline: [{ heading: '要点', items: ['項目'], checkbox: false }],
}
const network = vi.fn<typeof fetch>()
afterEach(() => {
  network.mockReset()
  vi.unstubAllGlobals()
})
const meta = {
  id,
  version: '1',
  ownedByMe: true,
  shared: false,
  permissions: [{ type: 'user', role: 'owner' }],
  trashed: false,
  capabilities: { canEdit: true },
  mimeType: 'application/vnd.google-apps.document',
  appProperties: { g2Document: marker },
}
const doc = {
  documentId: id,
  revisionId: 'a',
  tabs: [
    {
      tabProperties: { tabId: 't.synthetic' },
      documentTab: {
        body: {
          content: [
            { sectionBreak: {}, endIndex: 1 },
            { startIndex: 1, endIndex: 2, paragraph: { elements: [{ textRun: { content: '\n' } }] } },
          ],
        },
      },
    },
  ],
}
const result = { documentId: id, writeControl: { requiredRevisionId: 'b' } }
const update = { kind: 'update' as const, previous: { id, revision: 'a', version: '1' } }
function setup(...values: unknown[]) {
  vi.stubGlobal('fetch', network)
  for (const v of values) network.mockResolvedValueOnce(Response.json(v))
}
it('creates exactly one private document and captures only the acknowledged version', async () => {
  const after = { ...doc, revisionId: 'b' }
  setup({ id }, doc, meta, doc, meta, result, after, { ...meta, version: '2' }, after)
  expect(await deliverDrive({ ...base, action: { kind: 'create' } })).toEqual({
    ok: true,
    receipt: { id, revision: 'b', version: '2', fingerprint: expect.any(String) },
  })
  const calls = network.mock.calls
  expect(calls.filter((c) => c[1]?.method === 'POST')).toHaveLength(2)
  expect(calls[0]![0]).toBe('https://www.googleapis.com/drive/v3/files?fields=id')
  expect(calls[0]![1]!.body).not.toContain('項目')
  const { requests } = JSON.parse(String(calls[5]![1]?.body))
  for (const operation of requests) {
    const edit = Object.values(operation)[0] as { location?: unknown; range?: unknown }
    expect(edit.location ?? edit.range).toMatchObject({ tabId: 't.synthetic' })
  }
  expect(calls[5]![0]).toBe('https://docs.googleapis.com/v1/documents/file_1:batchUpdate')
  expect(JSON.parse(String(calls[5]![1]!.body)).writeControl.requiredRevisionId).toBe('a')
  for (const [url, init] of calls) {
    expect(String(url)).not.toContain(token)
    expect(init).toMatchObject({
      headers: { Authorization: 'Bearer ' + token },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    })
  }
})
it.each([
  { shared: true },
  { ownedByMe: false },
  { trashed: true },
  { capabilities: { canEdit: false } },
  { appProperties: { g2Document: crypto.randomUUID() } },
  { id: 'other' },
])('refuses an unsafe target %#', async (change) => {
  setup(doc, { ...meta, ...change }, doc)
  expect((await deliverDrive({ ...base, action: update })).ok).toBe(false)
  expect(network.mock.calls.every((c) => c[1]?.method === 'GET')).toBe(true)
})
it.each([
  { files: [] },
  { files: [{ id }, { id }] },
  { files: [{ id }], incompleteSearch: true },
  { files: [{ id }], nextPageToken: 'more' },
])('never creates after a lost response %#', async (list) => {
  setup(list)
  expect((await deliverDrive({ ...base, action: { kind: 'recover' } })).ok).toBe(false)
  expect(network).toHaveBeenCalledOnce()
  expect(network.mock.calls[0]![1]!.method).toBe('GET')
})
it('rejects a change between checks and a change since the last write', async () => {
  const changed = { ...doc, revisionId: 'x' }
  setup(doc, meta, changed, changed, { ...meta, version: '3' }, changed)
  for (let i = 0; i < 2; i++) expect((await deliverDrive({ ...base, action: update })).ok).toBe(false)
  expect(network.mock.calls.every((c) => c[1]?.method === 'GET')).toBe(true)
})
it('stops on cancellation before dispatch', async () => {
  setup()
  expect((await deliverDrive({ ...base, action: update, current: async () => false })).ok).toBe(false)
  expect(network).not.toHaveBeenCalled()
})
it.each(['create', 'update'])('does not retry when the %s reply is lost', async (kind) => {
  if (kind === 'update') setup(doc, meta, doc, meta)
  else setup()
  network.mockRejectedValueOnce(new Error('synthetic'))
  const outcome = await deliverDrive({ ...base, action: kind === 'create' ? { kind: 'create' } : update })
  expect(outcome).toEqual({ ok: false, reason: 'unknown' })
  expect(network.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
})
it('never records a later manual edit as its own write', async () => {
  const changed = { ...doc, revisionId: 'manual' }
  setup(doc, meta, doc, meta, result, changed, { ...meta, version: '3' }, changed)
  expect(await deliverDrive({ ...base, action: update })).toEqual({
    ok: true,
    unverified: true,
    receipt: { id, revision: 'b' },
  })
})
it('retains the acknowledged revision on loss of post-write connectivity', async () => {
  setup(doc, meta, doc, meta, result)
  network.mockRejectedValueOnce(new Error('offline'))
  expect(await deliverDrive({ ...base, action: update })).toEqual({
    ok: true,
    unverified: true,
    receipt: { id, revision: 'b' },
  })
})
it('refuses to overwrite a nonempty file found via recovery', async () => {
  const edited = {
    ...doc,
    tabs: [
      {
        tabProperties: { tabId: 't.synthetic' },
        documentTab: {
          body: {
            content: [
              { sectionBreak: {}, endIndex: 1 },
              { startIndex: 1, endIndex: 4, paragraph: { elements: [{ textRun: { content: '編集\n' } }] } },
            ],
          },
        },
      },
    ],
  }
  setup({ files: [{ id }] }, edited, meta, edited)
  expect(await deliverDrive({ ...base, action: { kind: 'recover' } })).toEqual({ ok: false, reason: 'conflict' })
  expect(network.mock.calls.every((c) => c[1]?.method === 'GET')).toBe(true)
})
it('stops if the local authorization is withdrawn after the metadata check', async () => {
  setup(doc, meta, doc)
  let counter = 0
  expect(await deliverDrive({ ...base, action: update, current: async () => ++counter < 4 })).toEqual({
    ok: false,
    reason: 'cancelled',
  })
  expect(network).toHaveBeenCalledTimes(3)
})

it('requires the same content and formatting when only the Drive version still matches', async () => {
  const after = { ...doc, revisionId: 'b' }
  setup(doc, meta, doc, meta, result, after, { ...meta, version: '2' }, after)
  const saved = await deliverDrive({ ...base, action: update })
  if (!saved.ok) throw Error()
  network.mockReset()
  const edited = {
    ...doc,
    revisionId: 'c',
    tabs: [{ ...doc.tabs[0], tabProperties: { ...doc.tabs[0]!.tabProperties, title: 'changed' } }],
  }
  setup(edited, { ...meta, version: '2' }, edited)
  expect(await deliverDrive({ ...base, action: { kind: 'update', previous: saved.receipt } })).toEqual({
    ok: false,
    reason: 'conflict',
  })
  expect(network.mock.calls.every((c) => c[1]?.method === 'GET')).toBe(true)
})

it.each(['headers', 'footers', 'positionedObjects', 'inlineObjects', 'footnotes'])(
  'refuses recovery with %s despite an empty body',
  async (key) => {
    const tab = doc.tabs[0]!
    const edited = { ...doc, tabs: [{ ...tab, documentTab: { ...tab.documentTab, [key]: { item: {} } } }] }
    setup({ files: [{ id }] }, edited, meta, edited, meta, result)
    expect((await deliverDrive({ ...base, action: { kind: 'recover' } })).ok).toBe(false)
    expect(network.mock.calls.every((c) => c[1]?.method === 'GET')).toBe(true)
  },
)
it.each([
  { shared: true },
  { permissions: [...meta.permissions, { type: 'anyone', role: 'reader' }] },
  { version: '2' },
])('rechecks the last file metadata before writing %#', async (change) => {
  setup(doc, meta, doc, { ...meta, ...change }, result)
  expect((await deliverDrive({ ...base, action: update })).ok).toBe(false)
  expect(network.mock.calls.every((c) => c[1]?.method === 'GET')).toBe(true)
})

it('warns when a file is shared during an acknowledged write', async () => {
  const after = { ...doc, revisionId: 'b' }
  setup(doc, meta, doc, meta, result, after, { ...meta, shared: true })
  expect(await deliverDrive({ ...base, action: update })).toEqual({
    ok: true,
    unverified: true,
    receipt: { id, revision: 'b' },
  })
})

it.each(['sessions', 'recaps', 'segments', 'deletion'])(
  'cancels when %s changes during the last Drive read',
  async (table) => {
    const db = new Dexie(base.database)
    db.version(1).stores({ [table]: 'id' })
    try {
      await db.open()
      setup(doc, meta, doc)
      network
        .mockImplementationOnce(async () => {
          await db.table(table).put({ id: 'session' })
          return Response.json(meta)
        })
        .mockResolvedValueOnce(Response.json(result))
      expect(await deliverDrive({ ...base, action: update })).toEqual({ ok: false, reason: 'cancelled' })
      expect(network).toHaveBeenCalledTimes(4)
    } finally {
      await db.delete()
    }
  },
)

it.each([undefined, {}, { tabId: '' }])(
  'rejects missing nested tab IDs even if a top-level ID exists %#',
  async (tabProperties) => {
    const invalid = { ...doc, tabs: [{ ...doc.tabs[0], tabId: 'unexpected', tabProperties }] }
    setup(invalid, meta, invalid, meta, result)
    expect((await deliverDrive({ ...base, action: update })).ok).toBe(false)
    expect(network).toHaveBeenCalledTimes(1)
  },
)
