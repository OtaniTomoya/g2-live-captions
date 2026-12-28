import { find } from 'linkifyjs'
import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { type bookmarkConnection, bookmarkRecord, containsStoredKey, hasDedicatedKey, type Settings } from './config'
import { abortable } from './llm/client'
import { bookmarkOrigin } from './providers'
import { type Hit, limitedBody } from './search'
import { SECRET_FORMATS } from './secret-formats'

const bookmarkText = z.strictObject({ title: z.string().min(1).max(320), content: z.string().max(1200) })
export type BookmarkText = z.infer<typeof bookmarkText>
export function usableBookmark(data: BookmarkText, settings: Settings) {
  return (
    bookmarkText.safeParse(data).success &&
    !!data.title.trim() &&
    [data.title, data.content].every((text) => {
      const normalized = text.normalize('NFKC')
      return (
        !backupCredential(text, settings) &&
        !find(normalized).length &&
        !normalized.includes('://') &&
        !/[\p{Cc}\p{Bidi_Control}]/u.test(text)
      )
    })
  )
}
export type BookmarkConnection = z.infer<typeof bookmarkConnection>
const label = z.string().max(8192).nullish()
const href = z.url({ protocol: /^https?$/ }).max(2048)
const drop = z.object({ title: label, excerpt: label, link: href })
const keep = z.object({
  title: label,
  content: z.object({ type: z.literal('link'), url: href, title: label, description: label }),
})
const controls = /[\p{Cc}\p{Bidi_Control}]/u
function shorten(value: string, limit: number) {
  const chars = Array.from(value)
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : value
}
function readHit(
  row: unknown,
  service: BookmarkConnection['service'],
  unsafe: (s: string) => boolean,
): Hit | undefined {
  const item = service === 'raindrop' ? drop.safeParse(row).data : keep.safeParse(row).data
  if (!item) return
  const raw = 'link' in item ? item.link : item.content.url
  if (controls.test(raw) || /\s|\\/u.test(raw) || unsafe(raw)) return
  const url = new URL(raw)
  if (url.href.length > 2048) return
  if (url.username || url.password || unsafe(url.href)) return
  const title = item.title?.trim() || ('content' in item && item.content.title?.trim())
  const excerpt = ('link' in item ? item.excerpt : item.content.description)?.trim() || ''
  if (!title && !excerpt) return
  const content = excerpt.replace(/\s+/gu, ' ')
  if ([title || '', content].some((t) => controls.test(t) || unsafe(t) || /<[^>]+>/u.test(t))) return
  return {
    title: shorten(title || '題名なし', 160),
    url: url.href,
    content: shorten(content, 600),
  }
}
type Failure = 'cancelled' | 'invalid' | 'access' | 'rate' | 'unusable' | 'timeout' | 'network' | 'config'
type Result = { ok: true; hits: Hit[]; truncated: boolean } | { ok: false; reason: Failure }
export function validBookmarkConnection(c: BookmarkConnection, settings: Settings) {
  const { origin, service, apiKey } = c
  const existing = settings.bookmarks[service]
  return (
    origin === bookmarkOrigin(service) &&
    !hasDedicatedKey(apiKey) &&
    !SECRET_FORMATS.some((pattern) => apiKey.search(pattern) >= 0) &&
    !(existing && existing.origin !== origin && existing.apiKey === apiKey) &&
    !containsStoredKey(apiKey, { ...settings, bookmarks: { ...settings.bookmarks, [service]: null } })
  )
}
export async function searchBookmarks(
  connection: z.infer<typeof bookmarkRecord>,
  query: string,
  settings: Settings,
  signal: AbortSignal,
  current: () => boolean,
): Promise<Result> {
  const fail = (reason: Failure): Result => ({ ok: false, reason })
  const stale = () => signal.aborted || !current() || settings.privateMode
  if (stale()) return fail('cancelled')
  const parsed = bookmarkRecord.safeParse(connection)
  if (!parsed.success) return fail('config')
  const { origin, service, apiKey } = parsed.data
  const saved = settings.bookmarks[service]
  if (
    saved?.revision !== parsed.data.revision ||
    saved.apiKey !== apiKey ||
    saved.origin !== origin ||
    saved.service !== service ||
    !validBookmarkConnection(parsed.data, settings)
  )
    return fail('config')
  const unsafe = (s: string) =>
    backupCredential(s, settings) ||
    s
      .normalize('NFKC')
      .replace(/[\s\p{Default_Ignorable_Code_Point}]/gu, '')
      .includes(apiKey)
  const q = query.trim()
  if (!q || q.length > 160 || controls.test(query) || unsafe(q)) return fail('invalid')
  const url =
    service === 'raindrop' ? new URL('/rest/v1/raindrops/0', origin) : new URL('/api/v1/bookmarks/search', origin)
  url.search = new URLSearchParams(
    service === 'raindrop' ? { search: q, perpage: '11' } : { q, limit: '11', includeContent: 'false' },
  ).toString()
  if (containsStoredKey(url.href, settings) || url.href.includes(apiKey)) return fail('invalid')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)])
  try {
    const response = await abortable(
      fetch(url.href, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + apiKey },
        signal: deadline,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      }),
      deadline,
    )
    if (response.status !== 200 || stale()) {
      void response.body?.cancel().catch(() => {})
      if (stale()) return fail('cancelled')
      return fail(response.status === 429 ? 'rate' : [401, 403].includes(response.status) ? 'access' : 'network')
    }
    const data = await abortable(limitedBody(response, deadline).json(), deadline).catch(() => undefined)
    if (deadline.aborted) return fail(signal.aborted ? 'cancelled' : 'timeout')
    if (stale()) return fail('cancelled')
    const rows =
      service === 'raindrop'
        ? z.object({ result: z.literal(true), items: z.array(z.unknown()) }).safeParse(data).data?.items
        : z.object({ bookmarks: z.array(z.unknown()) }).safeParse(data).data?.bookmarks
    if (!rows) return fail('invalid')
    const hits = rows
      .slice(0, 11)
      .map((row) => readHit(row, service, unsafe))
      .filter((h) => !!h)
      .filter(({ title, content }) => usableBookmark({ title, content }, settings))
    if (!hits.length && rows.length) return fail('unusable')
    return { ok: true, hits: hits.slice(0, 10), truncated: rows.length > 10 || hits.length < rows.length }
  } catch {
    return fail(stale() ? 'cancelled' : deadline.aborted ? 'timeout' : 'network')
  }
}
