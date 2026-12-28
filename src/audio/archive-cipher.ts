import { archiveId, blockSamples, recoverySecret, samplesPerHour, sealedBytes } from '../archive-protocol'
import { abortable } from '../llm/client'
import type { AudioBlock } from './archive-buffer'
import { PcmDecoder, toLeBytes } from './input'

const encode = new TextEncoder()

const domain = 'g2-live-captions/audio/v1'
const deadline = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(5000)])
const positive = (v: number, max: number) => Number.isSafeInteger(v) && v > 0 && v <= max

export function newRecoverySecret() {
  const raw = crypto.getRandomValues(new Uint8Array(32))
  return (
    'g2ar_' +
    btoa(String.fromCharCode(...raw))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .slice(0, -1)
  )
}

export async function intervalCipher(secret: string, group: string, interval: string, lifetime: AbortSignal) {
  const limit = deadline(lifetime)
  limit.throwIfAborted()
  if (!recoverySecret.safeParse(secret).success) throw Error()
  group = archiveId.parse(group)
  interval = archiveId.parse(interval)
  const raw = Uint8Array.from(atob(secret.slice(5).replaceAll('-', '+').replaceAll('_', '/') + '='), (c) =>
    c.charCodeAt(0),
  )
  const root = await abortable(crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']), limit)
  limit.throwIfAborted()
  const key = await abortable(
    crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: encode.encode(group),
        info: encode.encode(domain + '/' + interval),
      },
      root,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    ),
    limit,
  )
  function params(iv: Uint8Array<ArrayBuffer>, seq: number, count: number, terminal: boolean) {
    if (!Number.isSafeInteger(seq) || seq < 0) throw Error()
    if (terminal) {
      if (!positive(count, samplesPerHour) || Math.ceil(count / blockSamples) !== seq) throw Error()
    } else if (!positive(count, blockSamples) || seq >= samplesPerHour / blockSamples) throw Error()
    const additionalData = encode.encode(
      JSON.stringify([domain, group, interval, terminal ? 'seal' : 'pcm', seq, count]),
    )
    return { name: 'AES-GCM', iv, additionalData, tagLength: 128 }
  }
  async function encrypt(seq: number, count: number, block?: AudioBlock) {
    const signal = deadline(lifetime)
    signal.throwIfAborted()
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const algorithm = params(iv, seq, count, !block)
    const plain = new Uint8Array(8 + (block ? count * 2 : 0))
    new DataView(plain.buffer).setFloat64(0, block ? block.at : count, true)
    if (block) {
      if (!Number.isFinite(block.at) || !(block.pcm instanceof Int16Array)) throw Error()
      plain.set(toLeBytes(block.pcm), 8)
    }
    const data = await abortable(crypto.subtle.encrypt(algorithm, key, plain), signal)
    const result = new Uint8Array(iv.length + data.byteLength)
    result.set(iv)
    result.set(new Uint8Array(data), iv.length)
    return result
  }
  async function decrypt(seq: number, count: number, terminal: boolean, body: ArrayBuffer) {
    const signal = deadline(lifetime)
    signal.throwIfAborted()
    const algorithm = params(new Uint8Array(body, 0, 12), seq, count, terminal)
    if (body.byteLength !== sealedBytes(terminal ? 0 : count)) throw Error()
    const plain = await abortable(crypto.subtle.decrypt(algorithm, key, new Uint8Array(body, 12)), signal)
    const value = new DataView(plain).getFloat64(0, true)
    if (!Number.isFinite(value) || (terminal && value !== count)) throw Error()
    return { at: value, pcm: new PcmDecoder().decode(new Uint8Array(plain, 8)) }
  }
  return {
    block: (seq: number, data: AudioBlock) => encrypt(seq, data.pcm.length, data),
    seal: (blocks: number, samples: number) => encrypt(blocks, samples),
    read: (seq: number, count: number, data: ArrayBuffer) => decrypt(seq, count, false, data),
    async verify(blocks: number, samples: number, data: ArrayBuffer) {
      await decrypt(blocks, samples, true, data)
    },
  }
}
