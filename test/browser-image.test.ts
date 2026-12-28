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
