import type { DurableObjectNamespace, RateLimit } from '@cloudflare/workers-types'
import { calculatePKCECodeChallenge, generateRandomState } from 'oauth4webapi'
import { z } from 'zod'
import { fields, unique } from './form'
import { type Config, driveScope, type googleClient, tasksScope } from './google'
import type { Command } from './pair'

export interface PairBindings {
  APP_ORIGIN: string
  PAIRS: DurableObjectNamespace
  RATE: RateLimit
}
export type Env = PairBindings & Config
export function pairing(client: ReturnType<typeof googleClient>) {
  return providerPairing<Config>({
    ...client,
    exchange: client.requestGoogle,
    configured: (env) => !!env.GOOGLE_CLIENT_ID && !!env.GOOGLE_CLIENT_SECRET,
    provider: 'google',
  })
}
type Provider<C> = {
  provider: 'google' | 'microsoft'
  scope: string
  configured: (env: C) => boolean
  consent: (env: C, state: string, challenge: string) => string
  validated: (env: C, query: URLSearchParams, state: string) => URLSearchParams
  seal: (env: C, purpose: string, value: string) => Promise<string>
  open: (env: C, purpose: string, value: string) => Promise<string>
  exchange: (env: C, op: Parameters<ReturnType<typeof googleClient>['requestGoogle']>[1]) => Promise<unknown>
}
export function providerPairing<C extends { SERVICE_ORIGIN: string; ENVELOPE_KEY: string }>({
  scope,
  consent,
  open,
  exchange,
  seal,
  validated,
  configured,
  provider,
}: Provider<C>) {
  type Env = PairBindings & C
  const microsoft = provider === 'microsoft'

  const tasks = scope === tasksScope
  const drive = scope === driveScope
  const title = tasks
    ? 'Google ToDo リストの連携'
    : microsoft
      ? 'OneDriveの連携'
      : drive
        ? 'Google ドライブの連携'
        : 'カレンダーの連携'
  const info = tasks
    ? 'すべてのリストのタスクの読み取り、作成、編集、削除を許可します。アプリでは選んだリストのタスクだけを同期します。'
    : microsoft
      ? '会話の要約をWord文書に保存するため、このアプリ専用のフォルダー内でファイルの読み書きを許可します。'
      : drive
        ? 'このアプリで使うファイルの表示・編集・作成・削除を許可します。会話の要約を文書に保存するために使います。'
        : '自分のメインカレンダーの予定を読み取ります。変更や追加はしません。'
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const random = (length: number) =>
    Array.from(crypto.getRandomValues(new Uint8Array(length)), (v) => alphabet[v % 32]).join('')
  const code = z.string().regex(/^[A-HJ-NP-Z2-9]{12}$/)
  const verifier = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
  const transfer = z.strictObject({ code, verifier })
  const complete = transfer.extend({ confirmation: z.string().regex(/^[A-HJ-NP-Z2-9]{8}$/) })
  const challenge = z.strictObject({ challenge: verifier })
  const renewal = z.strictObject({ envelope: z.string().min(1).max(6000) })
  const pages = ['/connect', '/authorize', '/callback', '/confirm', '/denied', '/failed']
  const form =
    '<form action="/authorize" method="post" autocomplete="off"><label>アプリの連携コード<input name="code" maxlength="12" minlength="12" required autocapitalize="characters" spellcheck="false"></label><button>' +
    (microsoft ? 'Microsoft' : 'Google') +
    'で許可する</button></form>'
  const warning = '自分のスマホで連携を始めた場合だけ進んでください。連携コードと確認コードは誰にも教えないでください。'
  const failure = '連携できませんでした。アプリからやり直してください。'
  function page(content: string, status = 200) {
    return new Response(
      `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>:root{color-scheme:light dark;font:17px/1.7 system-ui}body{margin:8vh auto;padding:0 6vw;max-width:28rem}h1{font-size:1.45rem}input,button,strong{display:block;width:100%;box-sizing:border-box;font:inherit;padding:.75rem;margin:.6rem 0;border-radius:.6rem}input,strong{font-size:1.4rem;letter-spacing:.1em;text-align:center}button{background:#11644f;color:white;border:0}</style><h1>${title}</h1><p>${warning}</p>${content}</html>`,
      { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    )
  }
  const cookieName = tasks
    ? '__Host-g2-tasks'
    : microsoft
      ? '__Host-g2-onedrive'
      : drive
        ? '__Host-g2-drive'
        : '__Host-g2-calendar'
  function redirect(location: string, value?: string) {
    const headers = new Headers({ Location: location })
    if (value)
      headers.set('Set-Cookie', cookieName + '=' + value + '; Max-Age=300; Secure; HttpOnly; SameSite=Lax; Path=/')
    return new Response(null, { status: 303, headers })
  }
  function cookie(req: Request) {
    const values = req.headers
      .get('Cookie')
      ?.split(';')
      .map((s) => s.trim())
      .filter((s) => s.startsWith(cookieName + '='))
    if (values?.length !== 1) throw new Error()
    return values[0]?.slice(cookieName.length + 1) ?? ''
  }
  async function pair(env: Env, id: string, cmd: Command) {
    const stub = env.PAIRS.getByName(
      await calculatePKCECodeChallenge(
        tasks ? 'tasks:' + id : microsoft ? 'onedrive:' + id : drive ? 'drive:' + id : id,
      ),
    )
    const res = await stub.fetch('https://internal.invalid/', { method: 'POST', body: JSON.stringify(cmd) })
    if (!res.ok) throw new Error()
    return (await res.json()) as { expires: number; challenge: string; encrypted: string; state: string }
  }
  async function browserFlow(req: Request, env: Env, url: URL) {
    const path = url.pathname
    if (path === '/connect' && req.method === 'GET')
      return page('<p>' + info + '5分以内に手続きを完了してください。</p>' + form)
    if (path === '/authorize' && req.headers.get('Origin') === env.SERVICE_ORIGIN) {
      const { code: id } = z.strictObject({ code }).parse(await fields(req))
      const state = generateRandomState()
      const browser = generateRandomState()
      const value = await seal(env, 'browser', JSON.stringify({ id, browser, state }))
      const bound = await pair(env, id, { action: 'bind', browser: await calculatePKCECodeChallenge(browser), state })
      return redirect(consent(env, state, bound.challenge), value)
    }
    if (req.method !== 'GET') throw new Error()
    if (path === '/failed') return page(failure, 400)
    if (path === '/denied')
      return page('許可されませんでした。職場のアカウントでは管理者の制限も確認してください。', 400)
    if (path === '/confirm') {
      const { confirmation, expires } = JSON.parse(await open(env, 'result', cookie(req)))
      if (expires <= Date.now()) throw new Error()
      return page(
        (tasks
          ? '<p>やることを同期するための連携です。</p>'
          : microsoft
            ? '<p>許可後55秒以内、かつ連携開始から5分以内に確認してください。時間切れの場合は最初からやり直してください。</p>'
            : drive
              ? '<p>会話の要約を文書に保存するための連携です。</p>'
              : '') +
          '<p>この確認コードを元のアプリに入力してください。</p><strong>' +
          confirmation +
          '</strong>',
      )
    }
    if (path !== '/callback') throw new Error()
    const received = Date.now()
    const { id, browser, state } = JSON.parse(await open(env, 'browser', cookie(req)))
    const params = unique(url.searchParams)
    if (params.state !== state) throw new Error()
    if (params.error && !url.searchParams.has('code')) return redirect('/denied')
    const grant = validated(env, url.searchParams, state).get('code')
    if (!grant || grant.length > 4096) throw new Error()
    const confirmation = random(8)
    const accepted = await pair(env, id, {
      action: 'accept',
      ...(microsoft ? { deadline: received + 55_000 } : {}),
      state,
      browser: await calculatePKCECodeChallenge(browser),
      encrypted: await seal(env, 'grant:' + id, grant),
      confirmation: await calculatePKCECodeChallenge(confirmation),
    })
    return redirect('/confirm', await seal(env, 'result', JSON.stringify({ confirmation, expires: accepted.expires })))
  }
  async function appFlow(req: Request, env: Env, path: string) {
    if (req.method === 'OPTIONS')
      return new Response(null, {
        status: 204,
        headers: { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'X-G2-Pair' },
      })
    if (req.headers.get('X-G2-Pair') !== '1') throw new Error()
    const body = await fields(req)
    if (path === '/start') {
      const id = random(12)
      const { expires } = await pair(env, id, { action: 'start', ...challenge.parse(body) })
      return Response.json({ code: id, expires })
    }
    if (path === '/refresh' || path === '/revoke')
      return Response.json(await exchange(env, { ...renewal.parse(body), revoke: path === '/revoke' }))
    if (path === '/cancel') {
      const data = transfer.parse(body)
      await pair(env, data.code, { action: 'cancel', challenge: await calculatePKCECodeChallenge(data.verifier) })
      return Response.json({ cancelled: true })
    }
    if (path !== '/finish') throw new Error()
    const data = complete.parse(body)
    const claimed = await pair(env, data.code, {
      action: 'finish',
      challenge: await calculatePKCECodeChallenge(data.verifier),
      confirmation: await calculatePKCECodeChallenge(data.confirmation),
    })
    const grant = await open(env, 'grant:' + data.code, claimed.encrypted)
    if (Date.now() >= claimed.expires) throw new Error()
    return Response.json(await exchange(env, { grant, state: claimed.state, verifier: data.verifier }))
  }
  function origin(value: string) {
    const url = new URL(value)
    return url.origin === value && url.protocol === 'https:'
  }
  return {
    async fetch(req: Request, env: Env) {
      const url = new URL(req.url)
      const browser = pages.includes(url.pathname)
      let res: Response
      let cors = false
      try {
        if (
          !origin(env.SERVICE_ORIGIN) ||
          url.origin !== env.SERVICE_ORIGIN ||
          url.hash ||
          req.url.length > 8192 ||
          (url.pathname !== '/callback' && url.search) ||
          !configured(env) ||
          !env.ENVELOPE_KEY
        )
          throw new Error()
        if (!browser) {
          if (
            !origin(env.APP_ORIGIN) ||
            env.APP_ORIGIN === env.SERVICE_ORIGIN ||
            req.headers.get('Origin') !== env.APP_ORIGIN
          )
            throw new Error()
          cors = true
        }
        const ip = req.headers.get('CF-Connecting-IP')
        if (!ip || !(await env.RATE.limit({ key: ip })).success) {
          res = browser
            ? page('しばらく待ってからやり直してください。', 429)
            : Response.json({ error: 'rate' }, { status: 429 })
        } else res = browser ? await browserFlow(req, env, url) : await appFlow(req, env, url.pathname)
      } catch {
        res = browser ? page(failure, 400) : Response.json({ error: 'failed' }, { status: 400 })
      }
      if (url.pathname === '/callback' && res.status !== 303) res = redirect('/failed')
      if (cors) res.headers.set('Access-Control-Allow-Origin', env.APP_ORIGIN)
      res.headers.set('Vary', 'Origin')
      res.headers.set('Cache-Control', 'no-store')
      res.headers.set('Referrer-Policy', url.pathname === '/connect' ? 'same-origin' : 'no-referrer')
      res.headers.set('X-Content-Type-Options', 'nosniff')
      res.headers.set(
        'Content-Security-Policy',
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; style-src 'unsafe-inline'; form-action 'self' " +
          (microsoft ? 'https://login.microsoftonline.com' : 'https://accounts.google.com'),
      )
      return res
    },
  }
}
