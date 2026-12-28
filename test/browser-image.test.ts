import { expect, it } from 'vitest'
import { openImage, receiver, recipient, sealImage, sender } from '../src/browser-image'
import { jpeg } from './browser-jpeg'

const origin = 'https://relay.invalid'
async function setup(service = origin, code = 'ABCDEF') {
  const phone = await recipient()
  expect(phone.pair.privateKey.extractable).toBe(false)
  const a = await sender(origin, 'ABCDEF', phone.publicKey)
  const b = await receiver(service, code, phone.pair, a.enc)
  return { a, b }
}
it.each([
  [origin, 'ABC234'],
  ['https://other.invalid', 'ABCDEF'],
])('binds %s and %s', async (service, code) => {
  const { a, b } = await setup(service, code)
  expect(a.compare).not.toBe(b.compare)
  await expect(openImage(b.context, 1, await sealImage(a.context, 1, jpeg()))).rejects.toThrow()
})
it.each(['sequence', 'tag', 'replay', 'order', 'truncated', 'oversize'])(
  'rejects %s before handing off',
  async (kind) => {
    const { a, b } = await setup()
    expect(a.compare).toBe(b.compare)
    let frame = await sealImage(a.context, 1, jpeg())
    let id = 1
    switch (kind) {
      case 'sequence':
        new DataView(frame).setUint32(0, ++id)
        break
      case 'tag':
        new DataView(frame).setUint8(4, new DataView(frame).getUint8(4) ^ 1)
        break
      case 'replay':
        expect(await openImage(b.context, 1, frame)).toEqual(jpeg())
        break
      case 'order':
        frame = await sealImage(a.context, ++id, jpeg())
        break
      case 'truncated':
        frame = frame.slice(0, -1)
        break
      case 'oversize':
        frame = new ArrayBuffer(2097173)
        new DataView(frame).setUint32(0, id)
        break
    }
    await expect(openImage(b.context, id, frame)).rejects.toThrow()
  },
)
it.each(['width', 'height', 'empty', 'end', 'type'])('rejects an unsuitable JPEG %s on both ends', async (kind) => {
  const { a, b } = await setup()
  const data = new Uint8Array(jpeg())
  const sof = data.findIndex((x, i) => x === 192 && data[i - 1] === 255)
  expect(sof).toBeGreaterThan(0)
  if (kind === 'type') data[0] = 0
  else if (kind === 'end') data[data.length - 1] = 0
  else new DataView(data.buffer).setUint16(sof + (kind === 'width' ? 6 : 4), kind === 'empty' ? 0 : 1601)
  await expect(sealImage(a.context, 1, data.buffer)).rejects.toThrow()
  const aad = new DataView(new ArrayBuffer(9))
  aad.setUint8(0, 1)
  aad.setUint32(1, 1)
  aad.setUint32(5, data.length)
  const sealed = await a.context.seal(data, aad.buffer)
  const frame = new Uint8Array(sealed.byteLength + 4)
  frame[3] = 1
  frame.set(new Uint8Array(sealed), 4)
  await expect(openImage(b.context, 1, frame.buffer)).rejects.toThrow()
})

import { openAudio, sealAudio } from '../src/browser-image'

async function audioSetup() {
  const phone = await recipient()
  const a = await sender(origin, 'ABCDEF', phone.publicKey, 'audio')
  const b = await receiver(origin, 'ABCDEF', phone.pair, a.enc, 'audio')
  expect(a.compare).toBe(b.compare)
  return { a, b, phone }
}
it('separates tab audio and screenshot contexts even with identical pairing material', async () => {
  const { a, phone } = await audioSetup()
  const other = await receiver(origin, 'ABCDEF', phone.pair, a.enc)
  expect(other.compare).not.toBe(a.compare)
  await expect(
    openAudio(other.context, 1, 0, await sealAudio(a.context, 1, 0, new ArrayBuffer(1280))),
  ).rejects.toThrow()
})
it('keeps exact sample bytes, including discontinuous audio', async () => {
  const { a, b } = await audioSetup()
  const pcm = crypto.getRandomValues(new Uint8Array(1280)).buffer
  const first = await sealAudio(a.context, 1, 0, pcm)
  expect(first.byteLength).toBe(1304)
  expect(await openAudio(b.context, 1, 0, first)).toEqual({ offset: 0, pcm })
  expect(await openAudio(b.context, 2, 640, await sealAudio(a.context, 2, 1280, pcm))).toEqual({ offset: 1280, pcm })
})
it.each([-640, 1, 0.1, 230400000, NaN])('rejects invalid audio sample offset %s', async (offset) => {
  const { a } = await audioSetup()
  await expect(sealAudio(a.context, 1, offset, new ArrayBuffer(1280))).rejects.toThrow()
})
it.each(['header', 'tag', 'size', 'old', 'short'])('rejects audio %s', async (kind) => {
  const { a, b } = await audioSetup()
  if (kind === 'short') return expect(sealAudio(a.context, 1, 0, new ArrayBuffer(1279))).rejects.toThrow()
  const frame = await sealAudio(a.context, 1, 0, new ArrayBuffer(1280))
  if (kind === 'header') new DataView(frame).setUint32(0, 2)
  if (kind === 'tag') new DataView(frame).setUint8(4, new DataView(frame).getUint8(4) ^ 1)
  await expect(
    openAudio(b.context, kind === 'header' ? 2 : 1, kind === 'old' ? 640 : 0, kind === 'size' ? frame.slice(1) : frame),
  ).rejects.toThrow()
})
it.each([0, -1, 1.5, 4294967296])('refuses audio ID %s before encoding', async (id) => {
  const { a } = await audioSetup()
  await expect(sealAudio(a.context, id, 0, new ArrayBuffer(1280))).rejects.toThrow()
})
