import { generateRandomCodeVerifier } from 'oauth4webapi'
import { afterEach, expect, it, vi } from 'vitest'
import { calendarScope, driveScope, googleClient } from '../../worker/google'
import { microsoftClient as ms } from '../../worker/onedrive/client'
import { graphScope } from '../../worker/onedrive/limits'

const shared = { SERVICE_ORIGIN: 'https://example.invalid', ENVELOPE_KEY: btoa('a'.repeat(32)) }
const google = { ...shared, GOOGLE_CLIENT_ID: 'same', GOOGLE_CLIENT_SECRET: 'fixture' }
const config = { ...shared, ONEDRIVE_CLIENT_ID: 'same', ONEDRIVE_CLIENT_SECRET: 'fixture' }
const result = {
  access_token: 'sample-access',
  refresh_token: 'sample-refresh',
  token_type: 'Bearer',
  scope: 'Files.ReadWrite.AppFolder',
  expires_in: 3600,
}
const request = vi.fn<typeof fetch>()
afterEach(() => {
  vi.unstubAllGlobals()
  request.mockReset()
})
it.each([calendarScope, driveScope] as const)(
  'binds both directions to the provider even if secrets are reused %s',
  async (scope) => {
    const client = googleClient(scope)
    vi.stubGlobal('fetch', request)
    const fromGoogle = await client.seal(google, 'refresh', 'test')
    const fromMicrosoft = await ms.seal(config, 'refresh', 'test')
    await expect(ms.exchange(config, { envelope: fromGoogle, revoke: false })).rejects.toThrow()
    await expect(client.requestGoogle(google, { envelope: fromMicrosoft, revoke: false })).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  },
)
it('uses only the dedicated server and rotates the refresh envelope', async () => {
  vi.stubGlobal(
    'fetch',
    request
      .mockResolvedValueOnce(Response.json(result))
      .mockResolvedValueOnce(Response.json({ ...result, refresh_token: 'new' })),
  )
  const first = await ms.exchange(config, { grant: 'example', state: 'state', verifier: generateRandomCodeVerifier() })
  const next = await ms.exchange(config, { envelope: first.envelope, revoke: false })
  expect(next.scope).toBe(graphScope)
  expect(await ms.open(config, 'refresh', next.envelope)).toBe('new')
  for (const [url, init] of request.mock.calls) {
    expect(url).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/token')
    expect(init).toMatchObject({ redirect: 'manual', credentials: 'omit' })
  }
  expect(new URLSearchParams(String(request.mock.calls[1]?.[1]?.body)).get('scope')).toBe(
    graphScope + ' offline_access',
  )
})
it.each([undefined, 'Files.ReadWrite', 'Files.ReadWrite.AppFolder User.Read'])(
  'rejects scope %s on exchange and refresh',
  async (scope) => {
    vi.stubGlobal(
      'fetch',
      request.mockImplementation(async () => Response.json({ ...result, scope })),
    )
    await expect(
      ms.exchange(config, { grant: 'example', state: 'state', verifier: generateRandomCodeVerifier() }),
    ).rejects.toThrow()
    await expect(
      ms.exchange(config, { envelope: await ms.seal(config, 'refresh', 'test'), revoke: false }),
    ).rejects.toThrow()
  },
)
