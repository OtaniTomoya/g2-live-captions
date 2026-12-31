import { z } from 'zod'
import { inboxGrant, inboxRef, queryInbox } from './chesly-inboxes'
import { type Chat, chatPage, checkedChat, type Inbox, messagePage, sameChat } from './chesly-messages'
import {
  cheslyOwner,
  cheslyToken,
  containsStoredKey,
  type Settings,
  transientKeyConflict,
  unsafeCheslyOwner,
} from './config'
import { abortable } from './llm/client'
import type { Mode } from './modes'
import { CHESLY_API } from './providers'
import { limitedBody } from './search'
import { scriptContainsSecret } from './secret-formats'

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
const account = inboxRef.strip().extend({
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
function reader({ settings, token, signal, current, verify }: Source) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
  const live = () => !deadline.aborted && !settings.privateMode && current()
  const valid = async () => live() && (await abortable(verify(), deadline)) && live()
  async function get(path: string, bytes = 65536) {
    const url = CHESLY_API + path
    if (containsStoredKey(url, settings)) return { error: 'unsafe' } as const
    if (!(await valid()) || !live()) return { error: 'cancelled' } as const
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
    const data: unknown = await abortable(limitedBody(response, deadline, bytes).json(), deadline)
    return { data }
  }
  const unsafe = (s: string) =>
    [s, s.normalize('NFKC'), s.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFKC')].some(
      (value) => scriptContainsSecret(value) || containsStoredKey(value, settings) || value.includes(token),
    )

  return { valid, get, unsafe }
}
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
    const { valid, get, unsafe } = reader({ settings, token, signal, current, verify })
    const me = await get('/v1/me')
    if (me.error) return { error: me.error }
    const { user, key } = identity.parse(me.data)
    const owner = cheslyOwner.parse({ user: user.id, key: key.id, scope: key.scope })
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

type ReadSource = Pick<Source, 'settings' | 'current' | 'verify' | 'signal'> & { mode: Mode | null; inbox: Inbox }
type Failure = Extract<Discovery, { error: unknown }>
type Result<T> = { data: T } | Failure
async function readInbox<T>(
  source: ReadSource,
  read: (api: ReturnType<typeof reader>, inbox: Inbox) => Promise<Result<T>>,
): Promise<Result<T>> {
  const { settings, mode } = source
  const linked = settings.chesly
  if (!linked || settings.privateMode) return { error: 'access' }
  try {
    const inbox = queryInbox.parse(source.inbox)
    const match = (a: Inbox) => a.id === inbox.id && a.network === inbox.network
    if (mode !== null) {
      const grant = inboxGrant.safeParse(mode.inboxes)
      if (
        !grant.success ||
        grant.data.mode !== mode.id ||
        grant.data.name !== mode.name ||
        grant.data.revision !== linked.revision ||
        !grant.data.accounts.some(match)
      )
        return { error: 'access' }
    }
    const auth = {
      ...source,
      token: linked.apiKey,
      expected: linked.owner,
      signal: AbortSignal.any([source.signal, AbortSignal.timeout(20000)]),
    }
    const discovery = await discoverChesly(auth)
    if ('error' in discovery) return discovery
    if (!discovery.accounts.some((a) => match(a) && a.status === 'connected')) return { error: 'changed' }
    const api = reader(auth)
    const result = await read(api, inbox)
    return (await api.valid()) ? result : { error: 'cancelled' }
  } catch {
    return { error: source.signal.aborted ? 'cancelled' : 'unavailable' }
  }
}
export function listCheslyChats(source: ReadSource, cursor?: string) {
  return readInbox<ReturnType<typeof chatPage>>(source, async ({ get, unsafe }, inbox) => {
    const query = new URLSearchParams({ account_id: inbox.id, network: inbox.network, archived: 'false', limit: '50' })
    if (cursor !== undefined) {
      if (!cursor || cursor.length > 2048 || unsafe(cursor)) return { error: 'unsafe' }
      query.set('cursor', cursor)
      if (query.get('cursor') !== cursor) return { error: 'unsafe' }
    }
    const r = await get('/v1/chats?' + query, 262144)
    if (r.error) return { error: r.error }
    return { data: chatPage(r.data, inbox, unsafe) }
  })
}
export function listCheslyMessages(source: ReadSource, selected: Chat, purpose: 'read' | 'reply' = 'read') {
  return readInbox<Awaited<ReturnType<typeof messagePage>>>(source, async ({ get, unsafe }, inbox) => {
    const target = checkedChat(selected, inbox, unsafe)
    const path = '/v1/chats/' + target.id
    const check = await get(path)
    if (check.error) return { error: check.error }
    if (!sameChat(check.data, inbox, target)) return { error: 'changed' }
    const groupReply = purpose === 'reply' && target.type === 'group'
    if (
      groupReply &&
      (!target.member_count || checkedChat(check.data, inbox, unsafe).member_count !== target.member_count)
    )
      return { error: 'changed' }
    const r = await get(path + '/messages?limit=25', 524288)
    if (r.error) return { error: r.error }
    const data = await messagePage(r.data, target, unsafe)
    if (groupReply) {
      const last = await get(path)
      if (last.error) return { error: last.error }
      if (
        !sameChat(last.data, inbox, target) ||
        checkedChat(last.data, inbox, unsafe).member_count !== target.member_count
      )
        return { error: 'changed' }
    }
    return { data }
  })
}
