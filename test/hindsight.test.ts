import { beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, hasDedicatedKey, redact, SettingsSchema } from '../src/config'
import { hindsightSpeech, retainSpeech } from '../src/hindsight'
import { BUILTIN_MODES } from '../src/modes'
import { BACKUP_WORKERS, HINDSIGHT_ORIGINS, networkWhitelist } from '../src/providers'
import { session } from './helpers/lifecycle'

const apiKey = 'hsk_' + 'temporary-test-value-012345'
const origin = 'https://memory.invalid'
const bank = 'test-bank'
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const destination = { apiKey, origin, bank }
const item = { document: crypto.randomUUID(), content: '来週は木曜に集まります' }
const ack = { success: true, async: true, bank_id: bank, items_count: 1 }
const request = vi.fn<typeof fetch>()
const controller = new AbortController()
const send = () => retainSpeech(destination, item, settings, controller.signal, () => true)
beforeEach(() => {
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', request.mockReset())
  const hosts = HINDSIGHT_ORIGINS as Set<string>
  const saved = [...hosts]
  hosts.clear()
  hosts.add(origin)
  return () => {
    hosts.clear()
    for (const site of saved) hosts.add(site)
    vi.unstubAllGlobals()
  }
})
it('submits only one operation and requires a correlated acceptance', async () => {
  let operation = ''
  request.mockImplementationOnce(async (_, init) => {
    operation = JSON.parse(String(init?.body)).operation_id
    return Response.json({ ...ack, operation_id: operation })
  })
  expect(networkWhitelist()).toContain(origin)
  expect(await send()).toBe('accepted')
  expect(request).toHaveBeenCalledExactlyOnceWith(
    origin + '/v1/default/banks/test-bank/memories',
    expect.objectContaining({
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        async: true,
        operation_id: operation,
        items: [{ document_id: item.document, content: item.content }],
      }),
    }),
  )
})
it.each([
  { success: false },
  { async: false },
  { operation_id: crypto.randomUUID() },
  { items_count: 2 },
  { bank_id: 'other' },
  { padding: 'x'.repeat(8192) },
])('does not claim acceptance on bad receipts %#', async (patch) => {
  request.mockImplementationOnce(async (_, init) =>
    Response.json({ ...ack, operation_id: JSON.parse(String(init?.body)).operation_id, ...patch }),
  )
  expect(await send()).toBe('unknown')
  expect(request).toHaveBeenCalledOnce()
})
it.each([
  [401, 'access'],
  [403, 'access'],
  [429, 'busy'],
  [500, 'unknown'],
  [302, 'unknown'],
] as const)('does not retry HTTP %s', async (status, result) => {
  request.mockResolvedValueOnce(new Response(apiKey, { status }))
  expect(await send()).toBe(result)
  expect(request).toHaveBeenCalledOnce()
})
it('refuses a shared host, including on another port', async () => {
  const set = BACKUP_WORKERS as Set<string>
  const other = origin + ':8080'
  set.add(other)
  try {
    expect(await send()).toBe('invalid')
  } finally {
    set.delete(other)
  }
  expect(request).not.toHaveBeenCalled()
})
it.each([
  { origin: 'https://other.invalid' },
  { bank: 'a/b' },
  { bank: '..' },
  { bank: apiKey },
  { apiKey: 'bad' },
  { apiKey: 'sk-' + 'a'.repeat(28) },
  { apiKey: 'hsk_' + 'g2ac_' + 'a'.repeat(43) },
])('refuses malformed or unbound destinations %j', async (patch) => {
  expect(await retainSpeech({ ...destination, ...patch }, item, settings, controller.signal, () => true)).toBe(
    'invalid',
  )
  expect(request).not.toHaveBeenCalled()
})
it.each([' ', apiKey, [...apiKey].join('\u034f '), 'a'.repeat(32001)])(
  'rejects empty, unsafe and oversized text %#',
  async (content) => {
    expect(await retainSpeech(destination, { ...item, content }, settings, controller.signal, () => true)).toBe(
      'invalid',
    )
    expect(request).not.toHaveBeenCalled()
  },
)
it('refuses revoked ownership, private mode and aborted requests', async () => {
  expect(await retainSpeech(destination, item, settings, controller.signal, () => false)).toBe('cancelled')
  expect(await retainSpeech(destination, item, { ...settings, privateMode: true }, controller.signal, () => true)).toBe(
    'cancelled',
  )
  expect(await retainSpeech(destination, item, settings, AbortSignal.abort(), () => true)).toBe('cancelled')
  expect(request).not.toHaveBeenCalled()
})
it('interrupts a stalled upload without disclosing errors or replaying', async () => {
  const local = new AbortController()
  request.mockImplementationOnce(() => new Promise(() => {}))
  const result = retainSpeech(destination, item, settings, local.signal, () => true)
  local.abort(apiKey)
  expect(await result).toBe('unknown')
  expect(request).toHaveBeenCalledOnce()
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
})

const mode = BUILTIN_MODES[0]!
const stored = session(crypto.randomUUID())
const ended = {
  ...stored,
  modeId: mode.id,
  endedAt: 999,
  title: '会議の件名',
  state: { ...stored.state, prepNote: '予定', summary: '非公開の要約' },
  participants: [{ id: crypto.randomUUID(), name: '秘密の名前' }],
}
const line = {
  sessionId: ended.id,
  id: 1,
  at: 100,
  speaker: 'other' as const,
  text: '元の発言',
  editedText: '訂正済み',
}
it('projects only chronological microphone words, edits and joins', () => {
  expect(
    hindsightSpeech(
      ended,
      mode,
      [
        { ...line, id: 3, at: 200, editedText: 'です', joinedToPrevious: true },
        { ...line, source: 'tab', at: 150, id: 2, editedText: 'タブの声' },
        line,
      ],
      settings,
    ),
  ).toEqual({ content: '訂正済みです', count: 2 })
})
it('rejects unsaved, unfinished, imported and mixed conversations', () => {
  expect(hindsightSpeech(ended, { ...mode, noSave: true }, [line], settings)).toBeUndefined()
  expect(hindsightSpeech({ ...ended, endedAt: null }, mode, [line], settings)).toBeUndefined()
  expect(hindsightSpeech({ ...ended, imported: 'text' }, mode, [line], settings)).toBeUndefined()
  expect(hindsightSpeech(ended, mode, [{ ...line, sessionId: 'other' }], settings)).toBeUndefined()
  expect(hindsightSpeech(ended, mode, [{ ...line, source: 'tab' }], settings)).toBeUndefined()
})
it('blocks split stored credentials after removing tab speech', () => {
  const local = {
    ...settings,
    search: { ...settings.search, tavily: { ...settings.search.tavily, apiKey: 'secret123456' } },
  }
  expect(
    hindsightSpeech(
      ended,
      mode,
      [
        { ...line, editedText: 'secret' },
        { ...line, id: 2, source: 'tab' },
        { ...line, id: 3, editedText: '123456' },
      ],
      local,
    ),
  ).toBeUndefined()
})

it('protects even unsaved Hindsight keys in other provider settings and diagnostics', () => {
  expect(hasDedicatedKey(apiKey)).toBe(true)
  expect(redact(apiKey, settings)).not.toContain(apiKey)
})
it('rejects another dedicated key even across whitespace and invisible separators', async () => {
  const content = ['hsk', '_', 'another-test-value'].join('\n\u2800')
  expect(await retainSpeech(destination, { ...item, content }, settings, controller.signal, () => true)).toBe('invalid')
  expect(request).not.toHaveBeenCalled()
})
it('refuses oversize material rather than truncating or splitting it', () => {
  expect(hindsightSpeech(ended, mode, Array(5001).fill(line), settings)).toBeUndefined()
  const rows = Array.from({ length: 6 }, (_, i) => ({ ...line, id: i + 1, editedText: 'あ'.repeat(5400) }))
  expect(hindsightSpeech(ended, mode, rows, settings)).toBeUndefined()
})
it('never lets an older receipt acknowledge an edited submission', async () => {
  let first = ''
  request.mockImplementation(async (_, init) => {
    const id = JSON.parse(String(init?.body)).operation_id
    first ||= id
    return Response.json({ ...ack, operation_id: first })
  })
  expect(await send()).toBe('accepted')
  expect(
    await retainSpeech(destination, { ...item, content: '金曜に訂正' }, settings, controller.signal, () => true),
  ).toBe('unknown')
})
it.each([
  ['b'.repeat(31), 'accepted'],
  ['b'.repeat(32), 'invalid'],
  [crypto.randomUUID(), 'accepted'],
])('checks bank identifiers %s', async (name, expected) => {
  request.mockImplementation(async (_, init) =>
    Response.json({ ...ack, operation_id: JSON.parse(String(init?.body)).operation_id, bank_id: name }),
  )
  expect(await retainSpeech({ ...destination, bank: name }, item, settings, controller.signal, () => true)).toBe(
    expected,
  )
})
it('still blocks a UUID-shaped bank that is a stored credential', async () => {
  const name = crypto.randomUUID()
  const local = { ...settings, search: { ...settings.search, tavily: { ...settings.search.tavily, apiKey: name } } }
  expect(await retainSpeech({ ...destination, bank: name }, item, local, controller.signal, () => true)).toBe('invalid')
  expect(request).not.toHaveBeenCalled()
})
