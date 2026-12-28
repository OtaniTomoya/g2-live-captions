import { expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const session = { id: crypto.randomUUID(), endedAt: 15, modeName: '非公開モード' }
const rows = [{ id: 1, sessionId: session.id, at: 1, speaker: 'self' as const, text: '非公開の発言' }]
const sources = [{ id: 1, start: 0, quote: '非公開' }]
const recap = {
  sessionId: session.id,
  count: 1,
  revision: 0,
  points: [
    { kind: 'action' as const, text: '日程を確認', sources },
    { kind: 'key' as const, text: '例 <案> & 𠮷', sources },
  ],
}

import { afterEach } from 'vitest'
import { deliverOneDrive } from '../src/onedrive-delivery'

const marker = crypto.randomUUID()
const root = 'https://graph.microsoft.com/v1.0/me/drive'
const parent = { id: 'A!1', specialFolder: { name: 'approot' }, folder: {} }
const send = vi.fn<typeof fetch>()
afterEach(() => vi.unstubAllGlobals())
function run(current = async () => true) {
  vi.stubGlobal('fetch', send)
  return deliverOneDrive({
    approved: async () => true,
    marker,
    source: [settings, session, recap, rows],
    token: 'fixture-access',
    current,
    active: () => true,
    signal: new AbortController().signal,
  })
}
const reply = (val: unknown, status = 200) => new Response(JSON.stringify(val), { status })
it('uses one conflict-safe PUT relative to the checked folder and verifies the receipt', async () => {
  let saved: unknown
  send
    .mockReset()
    .mockResolvedValueOnce(reply(parent))
    .mockImplementationOnce(async (_, opts) => {
      saved = {
        id: 'B!2',
        eTag: 'v1',
        name: 'G2-' + marker + '.docx',
        size: (opts!.body as Blob).size,
        file: {},
        parentReference: { id: parent.id },
      }
      return reply(saved, 201)
    })
    .mockResolvedValueOnce(reply(parent))
    .mockImplementationOnce(async () => reply(saved))
  expect(await run()).toBe('saved')
  expect(send.mock.calls.map(([url]) => String(url).split('?')[0])).toEqual([
    root + '/special/approot',
    root + '/items/A!1:/G2-' + marker + '.docx:/content',
    root + '/special/approot',
    root + '/items/B!2',
  ])
  expect(send.mock.calls[1]![0]).toContain('?@microsoft.graph.conflictBehavior=fail')
  for (const [, opts] of send.mock.calls)
    expect(opts).toMatchObject({
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      headers: { Authorization: 'Bearer fixture-access' },
    })
})
it.each([
  { file: {} },
  { shared: {} },
  { remoteItem: {} },
  { deleted: {} },
  { id: '../' },
  { specialFolder: { name: 'other' } },
])('rejects unsafe folder %#', async (extra) => {
  send.mockReset().mockResolvedValueOnce(reply({ ...parent, ...extra }))
  expect(await run()).toBe('unsafe')
  expect(send).toHaveBeenCalledTimes(1)
})
it.each([
  [401, 'access'],
  [403, 'access'],
  [429, 'rate'],
  [409, 'unknown'],
  [423, 'unknown'],
  [507, 'unknown'],
  [500, 'unknown'],
  [200, 'unknown'],
] as const)('bounds failed uploads %i', async (status, expected) => {
  send.mockReset().mockResolvedValueOnce(reply(parent)).mockResolvedValueOnce(reply({}, status))
  expect(await run()).toBe(expected)
  expect(send).toHaveBeenCalledTimes(2)
})
it('blocks a stale source before contacting Graph', async () => {
  send.mockReset()
  expect(await run(async () => false)).toBe('cancelled')
  expect(send).not.toHaveBeenCalled()
})
it.each(['folder', 'shared', 'moved', 'size', 'identity', 'edited', 'offline', 'missing', 'expired'])(
  'does not claim a verified save after a %s change',
  async (change) => {
    let saved: Record<string, unknown> = {}
    send
      .mockReset()
      .mockResolvedValueOnce(reply(parent))
      .mockImplementationOnce(async (_, opts) => {
        saved = {
          ...(change === 'folder' ? { folder: {} } : {}),
          id: 'B!2',
          eTag: 'v1',
          name: 'G2-' + marker + '.docx',
          size: (opts!.body as Blob).size,
          file: {},
          parentReference: { id: parent.id },
        }
        return reply(saved, 201)
      })
      .mockResolvedValueOnce(reply(change === 'shared' ? { ...parent, shared: { scope: 'users' } } : parent))
      .mockImplementationOnce(async () => {
        if (change === 'folder') return reply(saved)
        if (change === 'offline') throw Error()
        if (change === 'missing' || change === 'expired') return reply({}, change === 'missing' ? 404 : 401)
        return reply({
          ...saved,
          ...(change === 'edited'
            ? { eTag: 'v2' }
            : change === 'moved'
              ? { parentReference: { id: 'other' } }
              : change === 'size'
                ? { size: 1 }
                : { id: 'other' }),
        })
      })
    expect(await run()).toBe('unknown')
    expect(send.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1)
  },
)
it('prevents upload when the authorization expires during the folder lookup', async () => {
  vi.stubGlobal('fetch', send)
  let active = true
  send.mockReset().mockImplementationOnce(async () => {
    active = false
    return reply(parent)
  })
  expect(
    await deliverOneDrive({
      approved: async () => true,
      marker,
      source: [settings, session, recap, rows],
      token: 'fixture-access',
      current: async () => true,
      active: () => active,
      signal: new AbortController().signal,
    }),
  ).toBe('cancelled')
  expect(send).toHaveBeenCalledTimes(1)
})
