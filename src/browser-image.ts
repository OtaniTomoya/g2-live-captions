import {
  Aes256Gcm,
  CipherSuite,
  DhkemP256HkdfSha256,
  HkdfSha256,
  type RecipientContext,
  type SenderContext,
} from '@hpke/core'
import { JPG } from 'image-size/types/jpg'
import { View } from 'image-size/types/view'
import { audioFrameBytes, audioSamples, maxImageFrame } from './browser-protocol'

const encoder = new TextEncoder()
const label = encoder.encode('g2-browser-confirm-v1')
const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() })
function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}
function point(value: string) {
  if (!/^04[0-9a-f]{128}$/.test(value)) throw Error()
  return Uint8Array.from(value.match(/../g)!, (p) => Number.parseInt(p, 16)).buffer
}
function info(origin: string, code: string, media?: 'audio') {
  return encoder.encode(
    [media === 'audio' ? 'g2-browser-audio-v1' : 'g2-browser-image-v1', 'browser-to-phone', origin, code].join('\0'),
  )
}
export async function recipient() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
  return { pair, publicKey: hex(await suite.kem.serializePublicKey(pair.publicKey)) }
}
export async function sender(origin: string, code: string, key: string, media?: 'audio') {
  const recipientPublicKey = await suite.kem.deserializePublicKey(point(key))
  const context = await suite.createSenderContext({ recipientPublicKey, info: info(origin, code, media) })
  return { context, enc: hex(context.enc), compare: hex(await context.export(label, 16)) }
}
export async function receiver(origin: string, code: string, pair: CryptoKeyPair, enc: string, media?: 'audio') {
  const context = await suite.createRecipientContext({
    recipientKey: pair,
    enc: point(enc),
    info: info(origin, code, media),
  })
  return { context, compare: hex(await context.export(label, 16)) }
}
function checkJpeg(data: ArrayBuffer) {
  const bytes = new Uint8Array(data)
  if (bytes.length > maxImageFrame - 20 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) throw Error()
  const view = View.from(bytes)
  if (!JPG.validate(view)) throw Error()
  const { width, height } = JPG.calculate(view)
  if (!(width > 0 && height > 0 && width <= 1600 && height <= 1600)) throw Error()
}
function aad(id: number, length: number, type = 1) {
  const view = new DataView(new ArrayBuffer(9))
  view.setUint8(0, type)
  view.setUint32(1, id)
  view.setUint32(5, length)
  return view.buffer
}
export async function sealImage(context: SenderContext, id: number, image: ArrayBuffer) {
  checkJpeg(image)
  const sealed = await context.seal(image, aad(id, image.byteLength))
  const frame = new Uint8Array(sealed.byteLength + 4)
  new DataView(frame.buffer).setUint32(0, id)
  frame.set(new Uint8Array(sealed), 4)
  return frame.buffer
}
export async function openImage(context: RecipientContext, id: number, frame: ArrayBuffer) {
  if (frame.byteLength < 21 || frame.byteLength > maxImageFrame || new DataView(frame).getUint32(0) !== id)
    throw Error()
  const image = await context.open(frame.slice(4), aad(id, frame.byteLength - 20))
  checkJpeg(image)
  return image
}

function checkAudioId(id: number) {
  if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) throw Error()
}
function checkOffset(offset: number, minimum: number) {
  if (!Number.isInteger(offset) || offset < minimum || offset % audioSamples !== 0 || offset >= 16000 * 4 * 3600)
    throw Error()
}
export async function sealAudio(context: SenderContext, id: number, offset: number, pcm: ArrayBuffer) {
  checkAudioId(id)
  checkOffset(offset, 0)
  if (pcm.byteLength !== audioSamples * 2) throw Error()
  const plain = new Uint8Array(4 + pcm.byteLength)
  new DataView(plain.buffer).setUint32(0, offset)
  plain.set(new Uint8Array(pcm), 4)
  const sealed = await context.seal(plain.buffer, aad(id, plain.byteLength, 2))
  const frame = new Uint8Array(audioFrameBytes)
  new DataView(frame.buffer).setUint32(0, id)
  frame.set(new Uint8Array(sealed), 4)
  return frame.buffer
}
export async function openAudio(context: RecipientContext, id: number, minimum: number, frame: ArrayBuffer) {
  checkAudioId(id)
  if (frame.byteLength !== audioFrameBytes || new DataView(frame).getUint32(0) !== id) throw Error()
  const plain = await context.open(frame.slice(4), aad(id, frame.byteLength - 20, 2))
  const offset = new DataView(plain).getUint32(0)
  checkOffset(offset, minimum)
  return { offset, pcm: plain.slice(4) }
}
