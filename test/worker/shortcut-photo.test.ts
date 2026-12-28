import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'
import worker, { type Env } from '../../worker/shortcut'
import { jpeg } from '../browser-jpeg'

const env = bindings as unknown as { PHOTOS: DurableObjectNamespace } & Env
const stub = () => env.PHOTOS.getByName('owner')
const url = 'https://photo.invalid/photo'
const app = 'https://app.invalid'
let ip = 0
function send(method: string, headers: Record<string, string>, body?: ArrayBuffer, suffix = '') {
  return worker.fetch(
    new Request(url + suffix, {
      method,
      headers: { 'CF-Connecting-IP': '192.0.2.' + (++ip % 240), ...headers },
      ...(body && { body }),
    }),
    env,
  )
}
function post(body = jpeg(), extra = {}) {
  return send('POST', { 'x-photo-write': env.PHOTO_KEY, 'Content-Type': 'image/jpeg', ...extra }, body)
}
function read(receipt: string, method = 'GET') {
  return send(method, { Origin: app, 'x-photo-receipt': receipt })
}
afterEach(async () => {
  await reset()
})

it('only accepts one simultaneous photo and lets the phone decrypt and acknowledge it', async () => {
  const responses = await Promise.all([post(), post()])
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409])
  const accepted = responses.find((r) => r.ok)!
  expect(accepted.headers.get('cache-control')).toBe('no-store')
  const receipt = await accepted.text()
  expect(receipt).toMatch(/^g2pr_[a-zA-Z0-9_-]{43}$/)
  const response = await read(receipt)
  expect(response.headers.get('access-control-allow-origin')).toBe(app)
  expect(response.headers.get('cache-control')).toBe('no-store')
  const sealed = await response.arrayBuffer()
  expect(sealed.byteLength).toBe(jpeg().byteLength + 28)
  const raw = Uint8Array.from(atob(receipt.slice(5).replaceAll('-', '+').replaceAll('_', '/') + '='), (c) =>
    c.charCodeAt(0),
  )
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt'])
  expect(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.slice(0, 12) }, key, sealed.slice(12))).toEqual(
    jpeg(),
  )
  expect(await (await read(receipt)).arrayBuffer()).toEqual(sealed)
  expect((await read(receipt, 'DELETE')).status).toBe(204)
  expect((await read(receipt)).status).toBe(404)
  const second = await (await post()).text()
  expect(second).not.toBe(receipt)
  expect((await read(receipt, 'DELETE')).status).toBe(404)
  expect((await read(second)).ok).toBe(true)
})
it.each(['issued', 'expires'])('invalidates %s boundary violations on access', async (field) => {
  const receipt = await (await post()).text()
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec(field === 'issued' ? 'UPDATE photo SET issued=issued+60000' : 'UPDATE photo SET expires=0')
  })
  expect((await read(receipt)).status).toBe(404)
  expect((await post()).status).toBe(201)
})
it('rearms an early alarm and removes expired content', async () => {
  const receipt = await (await post()).text()
  expect(await runDurableObjectAlarm(stub())).toBe(true)
  expect((await read(receipt)).ok).toBe(true)
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('UPDATE photo SET expires=0')
  })
  expect(await runDurableObjectAlarm(stub())).toBe(true)
  expect(
    await runInDurableObject(stub(), (_, ctx) => ctx.storage.sql.exec('SELECT * FROM photo').toArray().length),
  ).toBe(0)
})
it('rejects crossed credentials, browser writes and untrusted origins', async () => {
  for (const headers of [
    { Origin: app },
    { Cookie: 'a=b' },
    { Authorization: 'Bearer x' },
    { 'x-photo-write': 'g2pw_' + 'a'.repeat(42) + 'A' },
    { 'x-photo-receipt': env.PHOTO_KEY },
  ]) {
    expect((await post(jpeg(), headers)).status).toBe(403)
  }
  const receipt = await (await post()).text()
  expect((await read(env.PHOTO_KEY)).status).toBe(403)
  for (const origin of [undefined, 'null', 'https://bad.invalid']) {
    const res = await send('GET', { 'x-photo-receipt': receipt, ...(origin && { Origin: origin }) })
    expect(res.status).toBe(403)
    expect(res.headers.has('Access-Control-Allow-Origin')).toBe(false)
  }
  expect((await send('GET', { Origin: app, 'x-photo-receipt': receipt }, undefined, '?q=1')).status).toBe(403)
  expect((await read(receipt)).ok).toBe(true)
})
it('permits only receipt preflights', async () => {
  const options = (method: string, field: string) =>
    send('OPTIONS', { Origin: app, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': field })
  expect((await options('GET', 'X-Photo-Receipt')).status).toBe(204)
  expect((await options('DELETE', 'x-photo-receipt')).status).toBe(204)
  expect((await options('POST', 'x-photo-write')).status).toBe(403)
  expect((await options('GET', 'x-photo-receipt, x-photo-write')).status).toBe(403)
})
it('rejects oversized, incomplete, mislabelled and excessive-dimension inputs without occupying the slot', async () => {
  const large = new Uint8Array(jpeg())
  const marker = large.findIndex((b, i) => b === 255 && large[i + 1] === 192)
  expect(marker).toBeGreaterThan(0)
  large[marker + 5] = 40
  for (const body of [large.buffer, jpeg().slice(0, -1), new ArrayBuffer(1048577), new ArrayBuffer(4)]) {
    expect((await post(body)).ok).toBe(false)
  }
  expect((await post(jpeg(), { 'Content-Type': 'image/png' })).status).toBe(415)
  expect((await post()).ok).toBe(true)
})

it('limits accepted uploads across source IPs even when every photo is acknowledged', async () => {
  for (let i = 0; i < 6; i++) {
    const r = await post()
    expect(r.status).toBe(201)
    expect((await read(await r.text(), 'DELETE')).status).toBe(204)
  }
  expect((await post()).status).toBe(429)
})

it('does not reserve a slot for dimensions without a complete scan header and payload', async () => {
  const bytes = new Uint8Array(jpeg())
  const scan = bytes.findIndex((b, i) => b === 255 && bytes[i + 1] === 218)
  expect(scan).toBeGreaterThan(0)
  const end = scan + 2 + new DataView(bytes.buffer).getUint16(scan + 2)
  for (const bad of [
    Uint8Array.of(255, 216, 255, 192, 0, 17, 8, 0, 1, 0, 1, 255, 217),
    Uint8Array.of(...bytes.slice(0, end), 255, 217, 255, 217),
    ...[scan, scan + 4, end].map((i) => Uint8Array.of(...bytes.slice(0, i), 255, 217)),
  ]) {
    expect((await post(bad.buffer)).status).toBe(400)
  }
  expect((await post()).status).toBe(201)
})
it('keeps recent acceptances on clock rollback and returns a retry delay', async () => {
  await runInDurableObject(stub(), (_, ctx) => {
    for (let i = 0; i < 6; i++) ctx.storage.sql.exec('INSERT INTO accepted VALUES(?)', Date.now() + 1000)
  })
  const result = await post()
  expect(result.status).toBe(429)
  expect(result.headers.get('Retry-After')).toBe('60')
})
