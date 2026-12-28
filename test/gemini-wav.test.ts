import { expect, it } from 'vitest'
import { encodeSpeech } from '../src/stt/gemini-wav'

it.each([2048, 2049, 8000, 16000, 81920, 83967, 160000])('WAV agrees with %i signed mono samples', async (count) => {
  const pcm = Float32Array.from({ length: count }, (_, i) => 0.7 * Math.sin(i * 0.08))
  const data = Buffer.from(await encodeSpeech(pcm), 'base64')
  expect(data.subarray(0, 4).toString()).toBe('RIFF')
  expect(data.subarray(8, 12).toString()).toBe('WAVE')
  expect(data.readUInt16LE(20)).toBe(1)
  expect(data.readUInt16LE(22)).toBe(1)
  expect(data.readUInt32LE(24)).toBe(16000)
  expect(data.readUInt16LE(34)).toBe(16)
  expect(data.readUInt32LE(40)).toBe(2 * count)
  expect(pcm.every((x, i) => Math.abs(data.readInt16LE(44 + i * 2) - x * 32768) < 2)).toBe(true)
})
it.each([0, 176001])('rejects invalid size %i', async (count) => {
  await expect(encodeSpeech(new Float32Array(count))).rejects.toThrow()
})
