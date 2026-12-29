import { z } from 'zod'
import {
  cheslyOwner,
  cheslyToken,
  containsStoredKey,
  type Settings,
  transientKeyConflict,
  unsafeCheslyOwner,
} from './config'
import { abortable } from './llm/client'
import { CHESLY_API } from './providers'
import { limitedBody } from './search'
import { SECRET_FORMATS } from './secret-formats'

const identity = z.object({
  user: z.object({
    id: z
      .string()
      .max(160)
      .regex(/^usr_[a-zA-Z0-9_-]+$/),
  }),
  key: z.object({
    id: z
      .string()
      .max(160)
      .regex(/^[a-zA-Z0-9_-]+$/),
    scope: z.enum(['full', 'read']),
  }),
})
const account = z.object({
  id: z
    .string()
    .max(160)
    .regex(/^acct_[a-zA-Z0-9_-]+$/),
  network: z
    .string()
    .max(80)
    .regex(/^[A-Za-z0-9._-]+$/),
  display_name: z
    .string()
    .trim()
    .min(1)
    .max(150)
    .refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v.replaceAll('\u200D', '')))
    .nullable(),
  status: z.enum(['connected', 'disconnected', 'needs_attention']),
})
const list = z
  .object({ accounts: z.array(account).max(100) })
  .refine(({ accounts }) => new Set(accounts.map((a) => a.id)).size === accounts.length)
type Identity = { user: string; key: string; scope: 'read' | 'full' }
export type Discovery =
  | { owner: Identity; accounts: z.infer<typeof account>[] }
  | { error: 'access' | 'plan' | 'unsafe' | 'cancelled' | 'rate' | 'unavailable' | 'changed' }
type Source = {
  settings: Settings
  token: string
  signal: AbortSignal
  current: () => boolean
  verify: () => Promise<boolean>
  expected?: Identity | undefined
}
const known = (s: string) => SECRET_FORMATS.some((re) => s.search(re) >= 0)
export async function discoverChesly({
  settings,
  token,
  signal,
  current,
  verify,
  expected,
}: Source): Promise<Discovery> {
  try {
    if (!cheslyToken.safeParse(token).success || transientKeyConflict(token, { ...settings, chesly: null }))
      return { error: 'unsafe' }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    const live = () => !deadline.aborted && !settings.privateMode && current()
    const valid = async () => live() && (await abortable(verify(), deadline)) && live()
    async function get(path: '/v1/me' | '/v1/accounts') {
      const url = CHESLY_API + path
      if (containsStoredKey(url, settings)) return { error: 'unsafe' } as const
      if (!(await valid())) return { error: 'cancelled' } as const
      const response = await abortable(
        fetch(url, {
          method: 'GET',
          headers: { Authorization: 'Bearer ' + token },
          signal: deadline,
          redirect: 'error',
          cache: 'no-store',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
        }),
        deadline,
      )
      if (response.status !== 200 || response.redirected || !live()) {
        void response.body?.cancel().catch(() => {})
        return {
          error: !live()
            ? 'cancelled'
            : response.status === 402
              ? 'plan'
              : response.status === 429
                ? 'rate'
                : [401, 403].includes(response.status)
                  ? 'access'
                  : 'unavailable',
        } as const
      }
      const data: unknown = await abortable(limitedBody(response, deadline, 65536).json(), deadline)
      return { data }
    }
    const me = await get('/v1/me')
    if (me.error) return { error: me.error }
    const { user, key } = identity.parse(me.data)
    const owner = cheslyOwner.parse({ user: user.id, key: key.id, scope: key.scope })
    const unsafe = (s: string) =>
      [s, s.normalize('NFKC'), s.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFKC')].some(
        (value) => known(value) || containsStoredKey(value, settings) || value.includes(token),
      )
    if (unsafeCheslyOwner(owner, settings) || owner.user.includes(token) || owner.key.includes(token))
      return { error: 'unsafe' }
    if (expected && (owner.user !== expected.user || owner.key !== expected.key || owner.scope !== expected.scope))
      return { error: 'changed' }
    const inbox = await get('/v1/accounts')
    if (inbox.error) return { error: inbox.error }
    const { accounts } = list.parse(inbox.data)
    if (accounts.some((a) => unsafe(a.id) || unsafe(a.network) || unsafe(a.display_name ?? '')))
      return { error: 'unsafe' }
    return (await valid()) ? { owner, accounts } : { error: 'cancelled' }
  } catch {
    return { error: signal.aborted ? 'cancelled' : 'unavailable' }
  }
}
