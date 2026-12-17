import { env as bindings } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import worker, { type Env } from '../../worker/audience'

const env = bindings as unknown as Env
const origin = 'https://questions.invalid'
it('serves a locked-down guest page without leaking presenter details or requesting external assets', async () => {
  const get = (path: string) => worker.fetch(new Request(origin + path), env)
  const page = await get('/join')
  expect(page.status).toBe(200)
  const csp = page.headers.get('Content-Security-Policy')
  for (const rule of [
    "default-src 'none'",
    "script-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ])
    expect(csp).toContain(rule)
  expect(page.headers.get('Cache-Control')).toBe('no-store')
  expect(page.headers.get('Referrer-Policy')).toBe('no-referrer')
  expect(page.headers.has('Set-Cookie')).toBe(false)
  const body = await page.text()
  expect(body).toContain('lang="ja"')
  expect(body).toContain('再読み込み')
  expect(body).not.toContain(env.QUESTION_KEY)
  const scripts = [...body.matchAll(/<script[^>]* src="([^"]+)"/g)]
  expect(scripts.length).toBeGreaterThan(0)
  for (const [, path] of scripts) {
    expect(path).toMatch(/^\/[\w./-]+$/)
    const script = await get(path!)
    expect(script.status).toBe(200)
    expect(script.headers.get('Cache-Control')).toBe('no-store')
    expect(await script.text()).not.toMatch(/\/present|QUESTION_KEY|g2qa_/)
  }
  for (const path of ['/join?code=ABCDEF', '/join.html', '/guest', '/present', '/wrangler.jsonc']) {
    expect((await get(path)).ok).toBe(false)
  }
  expect((await worker.fetch(new Request('https://other.invalid/join'), env)).ok).toBe(false)
})
