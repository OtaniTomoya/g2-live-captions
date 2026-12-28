import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { intervalCipher, newRecoverySecret } from '../src/audio/archive-cipher'
import { audioService } from '../src/audio/archive-client'
import { ARCHIVE_WORKERS, archiveOrigin } from '../src/providers'

const origin = 'https://audio.invalid'
const group = crypto.randomUUID()
const interval = crypto.randomUUID()
const revision = crypto.randomUUID()
const secret = newRecoverySecret()
const apiKey = newRecoverySecret().replace('g2ar_', 'g2ac_')
const service = { origin, apiKey }
const workers = ARCHIVE_WORKERS as Set<string>
const fetcher = vi.fn<typeof fetch>()
const row = { group, interval, created: 1, expires: 86400001, blocks: 1, samples: 2, complete: 1 as const }
const signal = new AbortController().signal
const client = audioService(service, signal, () => true)
const binary = (bytes: Uint8Array<ArrayBuffer>) =>
  new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } })
beforeEach(() => {
  const saved = [...workers]
  workers.clear()
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', fetcher.mockReset())
  return () => {
    workers.clear()
    for (const site of saved) workers.add(site)
  }
})
afterEach(() => {
  vi.unstubAllGlobals()
})
it('sends sealed audio only to the bound service and verifies completion before reading', async () => {
  const writer = await intervalCipher(secret, group, interval, signal)
  const frame = { pcm: Int16Array.of(-3, 32767), at: 4321 }
  const bytes = await writer.block(0, frame)
  const seal = await writer.seal(1, 2)
  fetcher
    .mockResolvedValueOnce(Response.json({ revision, intervals: [row] }))
    .mockResolvedValueOnce(Response.json({ interval }, { status: 201 }))
  for (let i = 0; i < 2; i++) fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }))
  fetcher.mockResolvedValueOnce(binary(seal)).mockResolvedValueOnce(binary(bytes))
  expect(await client.list()).toEqual({ revision, intervals: [row] })
  expect(await client.open(revision, group, 1)).toBe(interval)
  await client.write({ op: 'append', interval, seq: 0, samples: 2 }, bytes)
  await client.write({ op: 'seal', interval, seq: 1 }, seal)
  const read = await client.reader(row, secret)
  expect(await read(0)).toEqual(frame)
  await expect(read(1)).rejects.toMatchObject({ reason: 'invalid' })
  expect(fetcher).toHaveBeenCalledTimes(6)
  for (const [url, init] of fetcher.mock.calls) {
    expect(url).toBe(origin + '/audio')
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'x-archive-key': apiKey },
    })
    expect(JSON.stringify(init)).not.toContain(secret)
  }
  expect(fetcher.mock.calls[2]?.[1]?.body).toEqual(bytes)
})
it('does not send stale or unbound credentials', async () => {
  for (const config of [
    { origin, apiKey: secret },
    { origin: 'https://other.invalid', apiKey },
  ]) {
    await expect(audioService(config, signal, () => true).list()).rejects.toMatchObject({ reason: 'access' })
  }
  workers.clear()
  expect(archiveOrigin()).toBeUndefined()
  await expect(client.list()).rejects.toMatchObject({ reason: 'access' })
  expect(fetcher).not.toHaveBeenCalled()
})
it('discards an answer after revocation and refuses further transfers', async () => {
  let active = true
  const scoped = audioService(service, signal, () => active)
  fetcher.mockImplementationOnce(async () => {
    active = false
    return Response.json({ revision, intervals: [] })
  })
  await expect(scoped.list()).rejects.toMatchObject({ reason: 'cancelled' })
  await expect(scoped.remove(revision, group)).rejects.toMatchObject({ reason: 'cancelled' })
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it.each(
  [[row, row], [{ ...row, samples: 0 }], [{ ...row, blocks: 2 }], [{ ...row, expires: 1 }]].map((intervals) => ({
    intervals,
  })),
)('rejects inconsistent index metadata', async ({ intervals }) => {
  fetcher.mockResolvedValueOnce(Response.json({ revision, intervals }))
  await expect(client.list()).rejects.toMatchObject({ reason: 'invalid' })
})
it('refuses incorrect terminal authentication and malformed reader metadata', async () => {
  await expect(client.reader({ ...row, blocks: 0 }, secret)).rejects.toMatchObject({ reason: 'invalid' })
  fetcher.mockResolvedValueOnce(binary(new Uint8Array(36)))
  await expect(client.reader(row, secret)).rejects.toMatchObject({ reason: 'decrypt' })
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it('limits responses and never passes through provider errors or retries', async () => {
  fetcher
    .mockResolvedValueOnce(Response.json({ interval, padding: 'a'.repeat(129) }, { status: 201 }))
    .mockRejectedValueOnce(Error(apiKey))
  for (let i = 0; i < 2; i++)
    await expect(client.open(revision, group, 3)).rejects.toMatchObject({ message: 'transfer' })
  expect(fetcher).toHaveBeenCalledTimes(2)
})
it.each([
  [403, 'access'],
  [404, 'missing'],
  [409, 'conflict'],
  [412, 'changed'],
  [429, 'busy'],
  [503, 'transfer'],
] as const)('maps status %s', async (status, reason) => {
  fetcher.mockResolvedValueOnce(new Response(apiKey, { status }))
  await expect(client.wipe(revision)).rejects.toMatchObject({ message: reason })
})
it('reads authenticated partial audio without requesting a nonexistent seal', async () => {
  const c = await intervalCipher(secret, group, interval, signal)
  const frame = { pcm: Int16Array.of(-45, 12), at: 123 }
  const bytes = await c.block(0, frame)
  fetcher.mockResolvedValueOnce(binary(bytes))
  const read = await client.reader({ ...row, complete: 0 }, secret)
  expect(fetcher).not.toHaveBeenCalled()
  expect(await read(0)).toEqual(frame)
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it('aborts hung requests and ignores transport error details', async () => {
  const controller = new AbortController()
  const scoped = audioService(service, controller.signal, () => true)
  fetcher.mockImplementationOnce(() => new Promise(() => {}))
  const pending = scoped.list()
  controller.abort(Error(apiKey))
  await expect(pending).rejects.toMatchObject({ message: 'cancelled' })
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it('rejects a write with the wrong byte count before fetch', async () => {
  await expect(client.write({ op: 'append', seq: 0, interval, samples: 1 }, new Uint8Array(36))).rejects.toMatchObject({
    reason: 'invalid',
  })
  expect(fetcher).not.toHaveBeenCalled()
})
it('rejects arbitrary data and a different interval even when lengths agree', async () => {
  const cipher = await intervalCipher(secret, group, interval, signal)
  const data = await cipher.block(0, { at: 32, pcm: Int16Array.of(1, 2) })
  fetcher.mockImplementation(async () => new Response(null, { status: 204 }))
  await expect(
    client.write({ op: 'append', interval: crypto.randomUUID(), seq: 0, samples: 2 }, data),
  ).rejects.toMatchObject({ reason: 'invalid' })
  await expect(client.write({ op: 'append', interval, seq: 0, samples: 2 }, new Uint8Array(40))).rejects.toMatchObject({
    reason: 'invalid',
  })
  data.fill(1)
  await expect(client.write({ op: 'append', interval, seq: 0, samples: 2 }, data)).rejects.toMatchObject({
    reason: 'invalid',
  })
  expect(fetcher).not.toHaveBeenCalled()
})
it('normalizes the interval UUID before comparing and sending the command', async () => {
  const id = 'ABCDABCD-1234-4567-89AB-ABCDEFABCDEF'
  const cipher = await intervalCipher(secret, group, id, signal)
  const bytes = await cipher.seal(1, 2)
  fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }))
  await client.write({ op: 'seal', interval: id, seq: 1 }, bytes)
  const headers = new Headers(fetcher.mock.calls[0]?.[1]?.headers)
  expect(JSON.parse(headers.get('x-archive-command')!)).toEqual({ op: 'seal', interval: id.toLowerCase(), seq: 1 })
})
