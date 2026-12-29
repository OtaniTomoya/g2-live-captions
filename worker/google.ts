import * as oauth from 'oauth4webapi'
import { z } from 'zod'
import { envelopes } from './envelopes'

export interface Config {
  SERVICE_ORIGIN: string
  GOOGLE_CLIENT_ID: string
  GOOGLE_CLIENT_SECRET: string
  ENVELOPE_KEY: string
}

const google = {
  issuer: 'https://accounts.google.com',
  token_endpoint: 'https://oauth2.googleapis.com/token',
  revocation_endpoint: 'https://oauth2.googleapis.com/revoke',
}
export const calendarScope = 'https://www.googleapis.com/auth/calendar.events.owned.readonly'
export const driveScope = 'https://www.googleapis.com/auth/drive.file'
export const tasksScope = 'https://www.googleapis.com/auth/tasks'
export function googleClient(scope: typeof calendarScope | typeof driveScope | typeof tasksScope) {
  const tokens = z.object({
    access_token: z
      .string()
      .max(4096)
      .regex(/^[a-zA-Z0-9._~+/-]+=*$/),
    token_type: z.literal('bearer'),
    refresh_token: z
      .string()
      .max(4096)
      .regex(/^[!-~]+$/)
      .optional(),
    expires_in: z.number().int().positive().max(86400),
    scope: z.literal(scope),
  })
  const { seal, open } = envelopes(scope, (env: Config) => env.GOOGLE_CLIENT_ID)
  function consent(env: Config, state: string, challenge: string) {
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    url.search = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: env.SERVICE_ORIGIN + '/callback',
      response_type: 'code',
      access_type: 'offline',
      scope,
      prompt: 'consent',
      include_granted_scopes: 'false',
      code_challenge_method: 'S256',
      code_challenge: challenge,
      state,
    }).toString()
    return url.href
  }
  function validated(env: Config, query: URLSearchParams, state: string) {
    if (query.getAll('code').length !== 1 || !query.get('code') || query.has('error')) throw new Error()
    return oauth.validateAuthResponse(google, { client_id: env.GOOGLE_CLIENT_ID }, query, state)
  }

  type Operation = { grant: string; state: string; verifier: string } | { envelope: string; revoke: boolean }
  async function requestGoogle(env: Config, op: Operation) {
    const client = { client_id: env.GOOGLE_CLIENT_ID }
    const auth = oauth.ClientSecretPost(env.GOOGLE_CLIENT_SECRET)
    const options = {
      signal: AbortSignal.timeout(10000),
      [oauth.customFetch]: async (url: string, init: RequestInit) => {
        const res = await fetch(url, { ...init, redirect: 'manual', credentials: 'omit' })
        if (res.status !== 200) throw new Error()
        if (url !== google.token_endpoint) return res
        // oauth4webapi normalizes string lifetimes via parseFloat. Require a JSON integer first.
        const raw = await res.text()
        z.object({ expires_in: tokens.shape.expires_in }).parse(JSON.parse(raw))
        return new Response(raw, { headers: { 'Content-Type': res.headers.get('Content-Type') ?? '' } })
      },
    }
    let result: unknown
    let previous: string | undefined
    if ('grant' in op) {
      const params = validated(env, new URLSearchParams({ state: op.state, code: op.grant }), op.state)
      const res = await oauth.authorizationCodeGrantRequest(
        google,
        client,
        auth,
        params,
        env.SERVICE_ORIGIN + '/callback',
        op.verifier,
        options,
      )
      result = await oauth.processAuthorizationCodeResponse(google, client, res)
    } else {
      previous = await open(env, 'refresh', op.envelope)
      if (op.revoke) {
        await oauth.processRevocationResponse(await oauth.revocationRequest(google, client, auth, previous, options))
        return { revoked: true }
      }
      result = await oauth.processRefreshTokenResponse(
        google,
        client,
        await oauth.refreshTokenGrantRequest(google, client, auth, previous, options),
      )
    }
    const token = tokens.parse(result)
    const refresh = token.refresh_token ?? previous
    if (!refresh) throw new Error()
    return {
      access: token.access_token,
      expiresIn: token.expires_in,
      envelope: await seal(env, 'refresh', refresh),
      scope,
    }
  }

  return { scope, seal, open, consent, validated, requestGoogle }
}
