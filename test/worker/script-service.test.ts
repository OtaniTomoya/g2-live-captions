import { evictAllDurableObjects, listDurableObjectIds, reset } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'
import worker, { type Env } from '../../worker/script'

const env = bindings as { SCRIPTS: DurableObjectNamespace } & Env
const origin = 'https://script.invalid'
const editor = 'https://app.invalid'
let ip = 0
function request(
  method: string,
  body?: string | Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
  suffix = '',
) {
  return worker.fetch(
    new Request(origin + '/agent/script' + suffix, {
      method,
      headers: {
        'CF-Connecting-IP': '192.0.2.' + (++ip % 240),
        ...(method !== 'OPTIONS' && { 'x-license-key': env.SCRIPT_KEY }),
        ...(method === 'PUT' && { 'content-type': 'text/markdown; charset=utf-8' }),
        ...headers,
      },
      ...(body !== undefined && { body }),
    }),
    env,
  )
}
afterEach(async () => {
  await reset()
})

it('round trips the last complete script, rejecting a stale revision even after recreation', async () => {
  expect((await request('GET')).status).toBe(404)
  const input = '# 導入\r\n本文\r\n## 話題'
  const put = await request('PUT', input)
  expect(put.ok).toBe(true)
  const read = await request('GET', undefined, { Origin: editor })
  expect(read.headers.get('Cache-Control')).toContain('no-store')
  expect(read.headers.get('Access-Control-Allow-Origin')).toBe(editor)
  expect(await read.text()).toBe(input.replaceAll('\r\n', '\n'))
  const tag = read.headers.get('etag')!
  expect(tag).toMatch(/^".+"$/)
  expect((await request('PUT', '変更', { 'If-Match': tag })).ok).toBe(true)
  expect((await request('DELETE', undefined, { 'If-Match': tag })).status).toBe(412)
  expect(await (await request('GET')).text()).toBe('変更')
  for (let i = 0; i < 2; i++) expect((await request('DELETE')).ok).toBe(true)
  expect((await request('GET')).status).toBe(404)
  expect((await request('PUT', input)).ok).toBe(true)
  expect((await request('PUT', '旧', { 'If-Match': tag })).status).toBe(412)
})
it('accepts 60000 code points, refuses malformed and oversized replacements without truncation', async () => {
  const max = '🌸'.repeat(60000)
  expect((await request('PUT', max)).ok).toBe(true)
  for (const input of [
    max + 'a',
    'a'.repeat(59999) + '\r\n',
    '\u202e本文',
    '\t',
    new Uint8Array([0xff]),
    env.SCRIPT_KEY,
  ]) {
    const r = await request('PUT', input)
    expect(r.ok).toBe(false)
    expect((await r.text()).includes(env.SCRIPT_KEY)).toBe(false)
  }
  expect(await (await request('GET')).text()).toBe(max)
})
it('only permits the configured browser origin and the dedicated credential', async () => {
  for (const headers of [
    { 'x-license-key': '' },
    { 'x-license-key': 'g2sc_' + 'b'.repeat(43) },
    { Origin: 'null' },
    { Origin: editor + '.invalid' },
    { Cookie: 'a=b' },
    { 'content-type': 'text/plain' },
  ]) {
    expect((await request('PUT', '本文', headers)).ok).toBe(false)
  }
  expect((await request('PUT', '本文', {}, '?x=1')).ok).toBe(false)
  expect((await request('GET')).status).toBe(404)
})
it('limits preflight to the configured editor, supported methods and headers', async () => {
  const preflight = (method: string, fields: string, origin = editor) =>
    request('OPTIONS', undefined, {
      Origin: origin,
      'Access-Control-Request-Method': method,
      'Access-Control-Request-Headers': fields,
    })
  for (const method of ['PUT', 'GET', 'DELETE']) {
    const response = await preflight(method, 'X-License-Key, Content-Type, If-Match')
    expect(response.status).toBe(204)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(editor)
    expect(response.headers.get('Vary')?.toLowerCase()).toContain('origin')
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull()
  }
  for (const response of [
    await preflight('PATCH', 'x-license-key'),
    await preflight('GET', 'x-license-key, authorization'),
    await preflight('PUT', 'x-license-key', editor + '.invalid'),
  ]) {
    expect(response.ok).toBe(false)
  }
})
it('counts the raw BOM and rejects broken multibyte input', async () => {
  const exact = '\ufeff' + '🌸'.repeat(59999)
  expect((await request('PUT', exact)).ok).toBe(true)
  for (const body of [
    exact + 'a',
    new Uint8Array([0xc0, 0x80]),
    new Uint8Array([0xed, 0xa0, 0x80]),
    new Uint8Array([0xf0, 0x9f]),
  ]) {
    expect((await request('PUT', body)).ok).toBe(false)
  }
  expect(await (await request('GET')).text()).toBe(exact.slice(1))
})
it('serializes simultaneous replacements and retains the winning version across eviction', async () => {
  const created = await request('PUT', '初稿', { 'If-None-Match': '*' })
  expect(created.status).toBe(204)
  const tag = created.headers.get('etag')!
  expect(tag).toBeTruthy()
  expect((await request('PUT', '上書き禁止', { 'If-None-Match': '*' })).status).toBe(412)
  const drafts = ['改訂案一', '改訂案二']
  const results = await Promise.all(drafts.map((text) => request('PUT', text, { 'If-Match': tag })))
  expect(results.map((r) => r.status).sort()).toEqual([204, 412])
  const winner = results.findIndex((r) => r.ok)
  await evictAllDurableObjects()
  const saved = await request('GET')
  expect(saved.headers.get('etag')).toBe(results[winner]!.headers.get('etag'))
  expect(await saved.text()).toBe(drafts[winner])
})
it('returns the same response for absent, malformed and incorrect keys without reaching storage', async () => {
  const before = await listDurableObjectIds<undefined>(env.SCRIPTS)
  const attempts = []
  for (const value of [undefined, '', 'bad', 'g2sc_' + 'x'.repeat(43)]) {
    const headers = new Headers({ 'CF-Connecting-IP': '192.0.2.244', Origin: editor })
    if (value !== undefined) headers.set('x-license-key', value)
    const response = await worker.fetch(new Request(origin + '/agent/script', { headers }), env)
    expect(response.status).toBe(403)
    expect(response.headers.get('Cache-Control')).toContain('no-store')
    attempts.push(await response.text())
  }
  expect(new Set(attempts).size).toBe(1)
  expect(await listDurableObjectIds<undefined>(env.SCRIPTS)).toHaveLength(before.length)
})
it('throttles an authenticated write before creating storage', async () => {
  const before = await listDurableObjectIds<undefined>(env.SCRIPTS)
  const key = '192.0.2.247'
  await Promise.all(Array.from({ length: 30 }, () => env.RATE.limit({ key })))
  expect((await request('PUT', '制限対象', { 'CF-Connecting-IP': key })).status).toBe(429)
  expect(await listDurableObjectIds<undefined>(env.SCRIPTS)).toHaveLength(before.length)
  expect((await request('GET')).status).toBe(404)
})
it('rejects unsupported or contradictory preconditions without replacing a script', async () => {
  const tag = (await request('PUT', '初稿')).headers.get('etag')!
  for (const headers of [
    { 'If-Match': '' },
    { 'If-Match': 'broken' },
    { 'If-Match': tag, 'If-None-Match': '*' },
    { 'If-None-Match': tag },
  ]) {
    expect((await request('PUT', '破棄', headers)).ok).toBe(false)
  }
  expect(await (await request('GET')).text()).toBe('初稿')
})
it('accepts ordinary English headings while blocking credentials in Markdown', async () => {
  const ordinary = '# Basic principles\nToken counts and token limits'
  expect((await request('PUT', ordinary)).status).toBe(204)
  for (const value of [
    'Authorization: Basic dXNlcjpwYXNz',
    'Bearer ' + 'x'.repeat(32),
    'g2rm_' + 'a'.repeat(43),
    'sk-' + 'a'.repeat(24),
  ]) {
    const response = await request('PUT', '# 原稿\n' + value)
    expect(response.status).toBe(422)
    expect(await response.text()).toBe('')
  }
  expect(await (await request('GET')).text()).toBe(ordinary)
})
it('exposes conditional errors only to the configured editor and rejects a missing service key', async () => {
  const initial = await request('PUT', '初稿', { Origin: editor })
  expect(initial.headers.get('Access-Control-Expose-Headers')).toContain('ETag')
  const version = initial.headers.get('ETag')!
  await request('PUT', '更新')
  const stale = await request('DELETE', undefined, { 'If-Match': version, Origin: editor })
  expect(stale.status).toBe(412)
  expect(stale.headers.get('Access-Control-Allow-Origin')).toBe(editor)
  const denied = await request('GET', undefined, { 'x-license-key': 'bad', Origin: editor })
  expect(denied.status).toBe(403)
  expect(denied.headers.get('Access-Control-Allow-Origin')).toBe(editor)
  const missing = await worker.fetch(
    new Request(origin + '/agent/script', { headers: { 'CF-Connecting-IP': '192.0.2.230' } }),
    { ...env, SCRIPT_KEY: '' },
  )
  expect(missing.status).toBe(403)
  expect(await (await request('GET')).text()).toBe('更新')
})
it.each(['__sk-proj-' + 'a'.repeat(32) + '__', '__AIza' + 'b'.repeat(35) + '__', '__Bearer ' + 'x'.repeat(32) + '__'])(
  'rejects Markdown-wrapped credentials %#',
  async (value) => {
    await request('PUT', '元の原稿')
    expect((await request('PUT', value)).ok).toBe(false)
    expect(await (await request('GET')).text()).toBe('元の原稿')
  },
)
it.each(['{"Authorization":"Basic dXNlcjpwYXNz"}', "{'authorization': 'Token abc'}", 'Basic dXNlcjpwYXNz'])(
  'refuses short embedded authentication values %#',
  async (value) => {
    await request('PUT', '先の原稿')
    const refused = await request('PUT', value)
    expect(refused.status).toBe(422)
    expect(await refused.text()).toBe('')
    expect(await (await request('GET')).text()).toBe('先の原稿')
  },
)
