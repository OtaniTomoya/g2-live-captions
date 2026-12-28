import * as oauth from 'oauth4webapi'
import { z } from 'zod'
import { envelopes } from '../envelopes'
import { boundedText } from '../form'
import { graphScope, returnedScope } from './limits'

export interface MicrosoftConfig {
  SERVICE_ORIGIN: string
  ONEDRIVE_CLIENT_ID: string
  ONEDRIVE_CLIENT_SECRET: string
  ENVELOPE_KEY: string
}
const base = 'https://login.microsoftonline.com/common/oauth2/v2.0'
const server = { issuer: 'https://login.microsoftonline.com/common/v2.0', token_endpoint: base + '/token' }
const token = z.object({
  access_token: z
    .string()
    .max(4096)
    .regex(/^[a-zA-Z0-9._~+/-]+=*$/),
  refresh_token: z
    .string()
    .max(4096)
    .regex(/^[!-~]+$/)
    .optional(),
  expires_in: z.int().positive().max(86400),
  token_type: z.literal('bearer'),
  scope: returnedScope,
})
const { seal, open } = envelopes(graphScope, (env: MicrosoftConfig) => env.ONEDRIVE_CLIENT_ID)
function consent(env: MicrosoftConfig, state: string, challenge: string) {
  const url = new URL(base + '/authorize')
  url.search = new URLSearchParams({
    client_id: env.ONEDRIVE_CLIENT_ID,
    redirect_uri: env.SERVICE_ORIGIN + '/callback',
    response_type: 'code',
    response_mode: 'query',
    scope: graphScope + ' offline_access',
    prompt: 'consent',
    code_challenge_method: 'S256',
    code_challenge: challenge,
    state,
  }).toString()
  return url.href
}
function validated(env: MicrosoftConfig, params: URLSearchParams, state: string) {
  if (params.getAll('code').length !== 1 || !params.get('code') || params.has('error')) throw new Error()
  return oauth.validateAuthResponse(server, { client_id: env.ONEDRIVE_CLIENT_ID }, params, state)
}
type Operation = { grant: string; state: string; verifier: string } | { envelope: string; revoke: boolean }
async function exchange(env: MicrosoftConfig, op: Operation) {
  const client = { client_id: env.ONEDRIVE_CLIENT_ID }
  const auth = oauth.ClientSecretPost(env.ONEDRIVE_CLIENT_SECRET)
  const options = {
    signal: AbortSignal.timeout(10000),
    [oauth.customFetch]: async (url: string, init: RequestInit) => {
      if (url !== server.token_endpoint) throw new Error()
      const res = await fetch(url, { ...init, redirect: 'manual', credentials: 'omit' })
      if (res.status !== 200 || !res.body) throw new Error()
      const raw = await boundedText(res.body, 32768)
      z.object({ expires_in: token.shape.expires_in }).parse(JSON.parse(raw))
      return new Response(raw, { headers: res.headers })
    },
  }
  let response: unknown
  let old: string | undefined
  if ('grant' in op) {
    const params = validated(env, new URLSearchParams({ state: op.state, code: op.grant }), op.state)
    response = await oauth.processAuthorizationCodeResponse(
      server,
      client,
      await oauth.authorizationCodeGrantRequest(
        server,
        client,
        auth,
        params,
        env.SERVICE_ORIGIN + '/callback',
        op.verifier,
        options,
      ),
    )
  } else {
    if (op.revoke) throw new Error()
    old = await open(env, 'refresh', op.envelope)
    response = await oauth.processRefreshTokenResponse(
      server,
      client,
      await oauth.refreshTokenGrantRequest(server, client, auth, old, {
        ...options,
        additionalParameters: { scope: graphScope + ' offline_access' },
      }),
    )
  }
  const result = token.parse(response)
  const refresh = result.refresh_token ?? old
  if (!refresh) throw new Error()
  return {
    access: result.access_token,
    scope: graphScope,
    expiresIn: result.expires_in,
    envelope: await seal(env, 'refresh', refresh),
  }
}
export const microsoftClient = { scope: graphScope, seal, open, consent, validated, exchange }
