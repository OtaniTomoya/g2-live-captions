import { z } from 'zod'
import { preparePhoto } from './chat-photo'
import { abortable } from './llm/client'
import { shortcutOrigin } from './providers'
import { limitedBody } from './search'

export const receiptCode = z.string().regex(/^g2pr_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
export type PhotoResult = { error: string } | { photo: string; warning?: string } | { deleted: true }
export async function receiveShortcut(
  site: string,
  code: string,
  discard: boolean,
  signal: AbortSignal,
  active: () => boolean,
): Promise<PhotoResult> {
  const valid = () => !signal.aborted && active() && shortcutOrigin() === site
  if (!valid() || !receiptCode.safeParse(code).success) return { error: '受取コードと接続先を確認してください。' }
  async function request(method: 'GET' | 'DELETE', limit: AbortSignal) {
    if (!valid() || limit.aborted) throw Error()
    const r = await abortable(
      fetch(site + '/photo', {
        method,
        headers: { 'x-photo-receipt': code },
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        signal: limit,
      }),
      limit,
    )
    if (method === 'DELETE' || r.status !== 200 || !valid()) void r.body?.cancel().catch(() => {})
    if (!valid()) throw Error()
    return r
  }
  const remove = async () => (await request('DELETE', AbortSignal.any([signal, AbortSignal.timeout(5000)]))).status
  const unavailable = '写真が見つかりません。コードを確認するか、写真を送り直してください。'
  const uncertain = '削除を確認できません。サーバーの写真は投稿から5分で期限が切れます。'
  const busy = '利用回数の上限です。1分待ってください。'
  try {
    if (discard) {
      const status = await remove()
      if (status === 204) return { deleted: true }
      return { error: status === 404 ? unavailable : status === 429 ? busy : uncertain }
    }
    const limit = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    const r = await request('GET', limit)
    if (r.status === 404) return { error: unavailable }
    if (r.status === 429) return { error: busy }
    if (r.status !== 200 || r.headers.get('content-type') !== 'application/octet-stream') {
      if (r.status === 200) void r.body?.cancel().catch(() => {})
      throw Error()
    }
    const body = await abortable(limitedBody(r, limit, 1048576 + 28).arrayBuffer(), limit)
    const raw = Uint8Array.from(atob(code.slice(5).replaceAll('-', '+').replaceAll('_', '/') + '='), (c) =>
      c.charCodeAt(0),
    )
    const key = await abortable(crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']), limit)
    const data = await abortable(
      crypto.subtle.decrypt({ name: 'AES-GCM', iv: body.slice(0, 12) }, key, body.slice(12)),
      limit,
    )
    if (!valid()) throw Error()
    const photo = await abortable(preparePhoto(new File([data], 'photo.jpg', { type: 'image/jpeg' }), limit), limit)
    if (!valid() || limit.aborted) throw Error()
    const status = await remove().catch(() => 0)
    if (!valid()) throw Error()
    return status === 204 || status === 404 ? { photo } : { photo, warning: uncertain }
  } catch {
    return {
      error: discard ? uncertain : '写真を受け取れません。通信状態を確認し、投稿から5分以内にもう一度お試しください。',
    }
  }
}
