import { afterEach, expect, it, vi } from 'vitest'
import { blockSamples, recoverySecret, sealedBytes } from '../src/archive-protocol'
import { intervalCipher, newRecoverySecret } from '../src/audio/archive-cipher'

const group = crypto.randomUUID()
const interval = crypto.randomUUID()
const secret = newRecoverySecret()
const signal = new AbortController().signal
const frame = { pcm: Int16Array.of(-32768, -1, 0, 1, 32767), at: 12345.25 }
afterEach(() => vi.restoreAllMocks())
it('restores exact signed samples and capture time with the owner recovery secret only', async () => {
  expect(recoverySecret.safeParse(secret).success).toBe(true)
  const writer = await intervalCipher(secret, group, interval, signal)
  const reader = await intervalCipher(secret, group.toUpperCase(), interval.toUpperCase(), signal)
  const a = await writer.block(0, frame)
  const b = await writer.block(0, frame)
  expect(a.length).toBe(sealedBytes(5))
  expect(a).not.toEqual(b)
  expect(await reader.read(0, 5, a.buffer)).toEqual(frame)
  const end = await writer.seal(1, 5)
  await expect(reader.verify(1, 5, end.buffer)).resolves.toBeUndefined()
  await expect(reader.verify(1, 4, end.buffer)).rejects.toThrow()
  await expect(reader.read(0, 5, end.buffer)).rejects.toThrow()
})
it('rejects altered, misordered and cross-interval data', async () => {
  const writer = await intervalCipher(secret, group, interval, signal)
  const bytes = await writer.block(0, frame)
  for (const other of [
    await intervalCipher(newRecoverySecret(), group, interval, signal),
    await intervalCipher(secret, crypto.randomUUID(), interval, signal),
    await intervalCipher(secret, group, crypto.randomUUID(), signal),
  ]) {
    await expect(other.read(0, 5, bytes.buffer)).rejects.toThrow()
  }
  await expect(writer.read(1, 5, bytes.buffer)).rejects.toThrow()
  await expect(writer.read(0, 4, bytes.buffer)).rejects.toThrow()
  bytes.fill(0, 0, 12)
  await expect(writer.read(0, 5, bytes.buffer)).rejects.toThrow()
})
it('accepts the last full block but no overflow, inconsistent count or invalid seal', async () => {
  const c = await intervalCipher(secret, group, interval, signal)
  const data = { pcm: new Int16Array(blockSamples), at: 120 }
  const max = await c.block(1799, data)
  expect((await c.read(1799, blockSamples, max.buffer)).pcm.length).toBe(blockSamples)
  await expect(c.block(1800, data)).rejects.toThrow()
  await expect(c.block(-1, data)).rejects.toThrow()
  await expect(c.block(0, { ...data, pcm: new Int16Array(0) })).rejects.toThrow()
  await expect(c.block(0, { ...data, pcm: new Int16Array(blockSamples + 1) })).rejects.toThrow()
  await expect(c.seal(2, blockSamples)).rejects.toThrow()
  await expect(c.seal(0, 0)).rejects.toThrow()
})
it('rejects wrong-purpose credentials without echoing them and honors cancellation', async () => {
  const bad = secret.replace('g2ar_', 'g2ac_')
  await expect(intervalCipher(bad, group, interval, signal)).rejects.toThrow(/^$/)
  const controller = new AbortController()
  const c = await intervalCipher(secret, group, interval, controller.signal)
  controller.abort()
  await expect(c.block(0, frame)).rejects.toThrow()
  await expect(c.seal(1, 5)).rejects.toThrow()
})
it('does not expose a secret in an abort reason', async () => {
  const controller = new AbortController()
  const c = await intervalCipher(secret, group, interval, controller.signal)
  controller.abort(Error(secret))
  await expect(c.block(0, frame)).rejects.toThrow(/^$/)
  await expect(intervalCipher(secret, group, interval, controller.signal)).rejects.toThrow(/^$/)
})
