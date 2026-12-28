import { expect, it, vi } from 'vitest'
import { checkedDispatch } from '../extension/dispatch'
import { embedded } from '../extension/embedded'
import { bindPresentation, directPresentation, framePermissions } from '../extension/frames'
import { access, CleanupFailure, exclusive, grant, sweep } from '../extension/permission'
import { source } from '../extension/source'

const origin = 'https://test-powerpoint.officeapps.live.com'
const top = {
  frameId: 0,
  parentFrameId: -1,
  documentId: 'a',
  frameType: 'outermost_frame',
  documentLifecycle: 'active',
  errorOccurred: false,
  url: 'https://example.sharepoint.com/_layouts/15/Doc.aspx?sourcedoc=abc',
}
const child = {
  ...top,
  frameId: 4,
  parentFrameId: 0,
  parentDocumentId: 'a',
  documentId: 'b',
  frameType: 'sub_frame',
  url:
    origin +
    '/p/PowerPointFrame.aspx?WOPISrc=' +
    encodeURIComponent('https://example.sharepoint.com/wopi/files/a') +
    '&opaque=sensitive',
}
const pair = [top, child]
it('limits optional access to one configured frame host in private builds', () => {
  const relay = 'wss://relay.example.invalid/slides'
  expect(framePermissions(undefined, relay)).toEqual({})
  expect(framePermissions(origin, relay)).toEqual({
    optional_permissions: ['webNavigation'],
    optional_host_permissions: [origin + '/*'],
  })
  for (const host of [
    'https://*.officeapps.live.com',
    'https://*/*',
    origin + '/',
    'http://powerpoint.office.com',
    origin + ':443',
    origin + '?test',
    origin + '#frag',
    origin + '.invalid',
    origin + '/path',
  ])
    expect(() => framePermissions(host, relay)).toThrow()
  expect(() => framePermissions(origin, undefined)).toThrow()
  expect(() => framePermissions(origin, origin.replace('https:', 'wss:') + '/slides')).toThrow()
})
it('requires a unique active direct frame and a single tenant with identified presentations', () => {
  expect(directPresentation(pair, 'a', origin)).toEqual({ documentId: 'b', origin })
  for (const change of [
    { frameType: 'fenced_frame' },
    { parentFrameId: 3 },
    { parentDocumentId: 'other' },
    { documentLifecycle: 'cached' },
    { documentLifecycle: 'prerender' },
    { errorOccurred: true },
    { url: child.url + '&wopisrc=other' },
    { url: origin + '/p/PowerPointFrame.aspx' },
    { url: child.url.replace('https:', 'http:') },
    { url: child.url.replace('live.com', 'live.com.invalid') },
    { url: child.url.replace('PowerPointFrame', 'WordFrame') },
    { url: child.url.replace('https%3A', 'http%3A') },
  ]) {
    expect(() => directPresentation([top, { ...child, ...change }], 'a', origin)).toThrow()
  }
  for (const url of [
    'https://other.invalid/doc?id=abc',
    top.url.replace('example.sharepoint.com', 'different.sharepoint.com'),
    top.url.replace('https:', 'http:'),
    top.url + '&sourceDoc=duplicate',
    top.url.replace('abc', ''),
    top.url.replace('Doc.aspx', 'redirect.aspx'),
  ])
    expect(() => directPresentation([{ ...top, url }, child], 'a', origin)).toThrow()
  expect(() => directPresentation([...pair, { ...child, documentId: 'c' }], 'a', origin)).toThrow()
  expect(() => directPresentation([child], 'a', origin)).toThrow()
})
it('permanently revokes changed pairs even if the original returns', async () => {
  for (const replacement of [
    [{ ...top, url: top.url.replace('abc', 'new') }, child],
    [top, { ...child, url: child.url.replace('files%2Fa', 'files%2Fb') }],
    [top, { ...child, documentId: 'replacement' }],
    [top, { ...child, frameId: 88 }],
    [top, { ...child, documentLifecycle: 'cached' }],
    [top, { ...child, url: child.url + '&another=value' }],
    [top],
  ]) {
    const binding = await bindPresentation(pair, 'a', origin)
    expect(JSON.stringify(binding)).toBe('{"documentId":"b"}')
    await binding.check(pair)
    await expect(binding.check(replacement)).rejects.toThrow()
    await expect(binding.check(pair)).rejects.toThrow()
  }
  const live = await bindPresentation(pair, 'a', origin)
  const checking = live.check(pair)
  live.revoke()
  await expect(checking).rejects.toThrow()
})
it('removes only the optional permissions still held', async () => {
  const remove = vi.fn().mockResolvedValue(true)
  vi.stubGlobal('chrome', {
    permissions: {
      getAll: async () => ({ permissions: ['activeTab', 'webNavigation'], origins: ['https://other.invalid/*'] }),
      remove,
    },
  })
  try {
    await access(origin).remove()
    remove.mockResolvedValue(false)
    await expect(access(origin).remove()).rejects.toBeInstanceOf(CleanupFailure)
    expect(remove).toHaveBeenCalledWith({ permissions: ['webNavigation'], origins: [] })
  } finally {
    vi.unstubAllGlobals()
  }
})
it('rejects a late or removed grant', async () => {
  const life = new AbortController()
  await expect(
    grant(
      life.signal,
      async () => true,
      async () => false,
    ),
  ).rejects.toThrow()
  await expect(
    grant(
      life.signal,
      async () => {
        life.abort()
        return true
      },
      async () => true,
    ),
  ).rejects.toThrow()
})
// Node 22 lacks the browser lock manager. Supply the exact lock outcomes for this path.
function locks(...grants: boolean[]) {
  vi.stubGlobal('navigator', {
    locks: {
      request: vi.fn(async (_key: string, _options: object, run: (lock: object | null) => Promise<unknown>) =>
        run(grants.shift() ? {} : null),
      ),
    },
  })
}
it('excludes other owners and releases after exceptions', async () => {
  locks(true, false, false, true)
  try {
    const remove = vi.fn(async () => {})
    const life = new AbortController()
    await expect(
      exclusive(life.signal, remove, async () => {
        expect(await sweep(remove)).toBe(false)
        await expect(exclusive(life.signal, remove, async () => {})).rejects.toThrow()
        throw Error('exit')
      }),
    ).rejects.toThrow('exit')
    expect(remove).toHaveBeenCalledTimes(2)
    expect(await sweep(remove)).toBe(true)
  } finally {
    vi.unstubAllGlobals()
  }
})
it.each(['ok', 'timeout', 'lost', 'replacement', 'close', 'superseded', 'expired-guard'])(
  'validates final dispatch after document verification %s',
  async (scenario) => {
    const life = new AbortController(),
      turn = new AbortController()
    let permitted = true,
      allowed = true,
      inspections = 0
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const dispatch = checkedDispatch({
        life: life.signal,
        permitted: async () => permitted,
        document: async () => {
          if (++inspections !== 3) return
          switch (scenario) {
            case 'timeout':
              clock.mockReturnValue(1251)
              break
            case 'lost':
              permitted = false
              break
            case 'replacement':
              throw Error()
            case 'close':
              life.abort()
              break
            case 'superseded':
              turn.abort()
              break
            case 'expired-guard':
              allowed = false
              break
          }
        },
      })
      const messages: object[] = []
      const slides = source(
        <T>(msg: object, signal: AbortSignal, guard?: { allowed: () => boolean; expiresAt: number }) =>
          dispatch(
            signal,
            async () => {
              messages.push(msg)
              return ('delta' in msg ? { kind: 'sent' } : { page: 1, total: 2, notes: '' }) as T
            },
            guard,
          ),
        2,
        ['local-only', 'private-second'],
      )
      const first = await slides.read(turn.signal)
      expect(first.notes).toBe('local-only')
      const movement = slides.move(first, 1, turn.signal, { expiresAt: 5000, allowed: () => allowed })
      if (scenario === 'ok') expect(await movement).toEqual({ kind: 'sent' })
      else await expect(movement).rejects.toThrow()
      expect(messages.length).toBe(scenario === 'ok' ? 3 : 2)
      expect(JSON.stringify(messages)).not.toContain('local-only')
      expect(inspections).toBe(3)
    } finally {
      clock.mockRestore()
    }
  },
)
it.each(['cancel', 'refuse', 'closed', 'changed', 'allowed'])(
  'binds only the chosen frame and tears down permission on %s',
  async (scenario) => {
    locks(true)
    const life = new AbortController()
    const failed = vi.fn(() => life.abort())
    const remove = vi.fn(async () => true)
    const ready = vi.fn()
    const disconnect = vi.fn()
    const addListener = vi.fn()
    const removeListener = vi.fn()
    const executeScript = vi.fn(async () => [{ result: 'ticket', documentId: 'b' }])
    const connect = vi.fn(() => ({ disconnect, onDisconnect: { addListener } }))
    const request = vi.fn(async () => {
      if (scenario === 'closed') life.abort()
      return scenario !== 'refuse'
    })
    const required = { permissions: ['webNavigation'], origins: [origin + '/*'] }
    const getAll = vi.fn().mockResolvedValueOnce({}).mockResolvedValue(required)
    const getAllFrames = vi.fn(async () => (scenario === 'changed' ? [top] : pair))
    vi.stubGlobal('chrome', {
      permissions: { request, contains: async () => true, getAll, remove, onRemoved: { addListener, removeListener } },
      webNavigation: { getAllFrames },
      scripting: { executeScript },
      tabs: { connect },
      runtime: { connect: () => ({ disconnect, onDisconnect: { addListener } }) },
    })
    try {
      const work = embedded({
        tabId: 42,
        root: 'a',
        host: origin,
        parent: async <T>() => 'PowerPoint' as T,
        life: life.signal,
        prompt: (accept) => {
          if (scenario === 'cancel') life.abort()
          else accept()
        },
        ready: () => {
          ready()
          life.abort()
        },
        failed,
      })
      if (scenario === 'allowed') {
        await work
        expect(ready).toHaveBeenCalledOnce()
        expect(connect).toHaveBeenCalledWith(42, { documentId: 'b', name: 'ticket' })
        expect(executeScript).toHaveBeenCalledTimes(2)
        expect(executeScript).toHaveBeenNthCalledWith(1, {
          target: { tabId: 42, documentIds: ['b'] },
          files: ['content.js'],
        })
        expect(disconnect).toHaveBeenCalledTimes(2)
      } else {
        await expect(work).rejects.not.toBeInstanceOf(CleanupFailure)
        expect(ready).not.toHaveBeenCalled()
        expect(executeScript).not.toHaveBeenCalled()
      }
      if (scenario !== 'cancel') expect(request).toHaveBeenCalledWith(required)
      else expect(request).not.toHaveBeenCalled()
      if (!['allowed', 'changed'].includes(scenario)) expect(getAllFrames).not.toHaveBeenCalled()
      expect(remove).toHaveBeenCalledWith(required)
    } finally {
      vi.unstubAllGlobals()
    }
  },
)
