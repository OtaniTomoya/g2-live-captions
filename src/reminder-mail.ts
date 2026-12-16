import { z } from 'zod'
import { mailRecord, type Settings } from './config'
import { abortable } from './llm/client'
import { reminderOrigin } from './providers'
import type { Reminder } from './reminders'
import { limitedBody } from './search'
import type { Env } from './ui/env'

export type MailConnection = NonNullable<Settings['mail']>
export const mailId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
const reply = z.strictObject({
  state: z.enum([
    'waiting',
    'accepted',
    'unknown',
    'disabled',
    'expired',
    'cancelled',
    'erased',
    'late',
    'invalid',
    'limit',
    'missing',
  ]),
})
type State = z.infer<typeof reply>['state'] | 'unconfirmed' | 'cancelling' | 'absent'
export type Booking = { generation: string; id: string; revision: string; state: State }
export const mailLabels: Record<State, string> = {
  waiting: '予約済み',
  accepted: '配信サービスが受け付けました。到着は未確認です',
  unknown: '送信結果不明。再送しません',
  disabled: '設定変更で停止',
  expired: '期限切れ',
  cancelled: '取消済み',
  erased: '予約を消去済み',
  late: '消去済み。送信済みの可能性があります',
  invalid: '日時を確認して通知を作り直してください',
  limit: '予約上限のため登録できません',
  missing: '記録なし。遅れて登録される可能性があります',
  unconfirmed: '予約未確認。接続とキーを確認してください',
  cancelling: '取消未確認。送信される可能性があります',
  absent: '今後の予約なし。送信結果は不明です',
}
export const pendingMail = (m?: Booking) => !!m && ['waiting', 'unconfirmed', 'missing', 'cancelling'].includes(m.state)
export const stopMail =
  'メールが届く可能性があります。停止するには配信元を無効にし、再開前に専用キーを変更してください。'
async function request(connection: MailConnection, fields: Record<string, string>) {
  try {
    if (!mailRecord.safeParse(connection).success || connection.origin !== reminderOrigin()) return
    const signal = AbortSignal.timeout(10000)
    const res = await abortable(
      fetch(connection.origin + '/reminders', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + connection.apiKey },
        body: new URLSearchParams({ ...fields, generation: connection.generation }),
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal,
      }),
      signal,
    )
    if (res.status !== 200 || res.redirected) {
      void res.body?.cancel().catch(() => {})
      return
    }
    return reply.parse(await abortable(limitedBody(res, signal, 1024).json(), signal)).state
  } catch {
    return
  }
}
export async function eraseMail(connection: MailConnection, env?: Env) {
  const result = await request(connection, { action: 'erase' })
  if (env && (result === 'erased' || result === 'late') && env.store.active()) {
    try {
      await env.store.db.reminders
        .filter((r) => r.mail?.generation === connection.generation && pendingMail(r.mail))
        .modify((r) => {
          if (r.mail) r.mail = { ...r.mail, state: result, revision: mailId() }
        })
    } catch {
      return '予約を消去しましたが端末の表示を更新できませんでした。'
    }
  }
  return result === 'erased'
    ? '未送信の予約を消去しました。'
    : result === 'late'
      ? '予約を消去しましたが、送信開始後のメールは取り消せません。'
      : stopMail
}

export async function booking(
  env: Env,
  row: Reminder,
  action: 'register' | 'status' | 'cancel',
  active: () => boolean,
) {
  const { store } = env
  const { db } = store
  const connection = store.get().settings.mail
  const adding = action === 'register'
  if (
    env.controller.demo ||
    !connection ||
    connection.origin !== reminderOrigin() ||
    (!adding && (!pendingMail(row.mail) || row.mail?.generation !== connection.generation))
  )
    return
  let committedCancel = false
  const current = () => (committedCancel || active()) && store.active() && store.get().settings.mail === connection
  const valid = (r?: Reminder) =>
    current() &&
    r &&
    r.at === row.at &&
    r.title === row.title &&
    (!adding ||
      (!r.shown && !store.get().settings.privateMode && r.at > Date.now() && r.at - Date.now() <= 365 * 86400000))
  if (
    (adding && row.mail) ||
    !valid(row) ||
    !(await abortable(store.verifyMail(connection), AbortSignal.timeout(5000)))
  )
    return
  const next: Booking = {
    generation: connection.generation,
    id: row.mail?.id ?? mailId(),
    revision: mailId(),
    state: action === 'cancel' ? 'cancelling' : 'unconfirmed',
  }
  if (!/^[a-f0-9]{32}$/.test(next.id)) return
  // A status lookup never takes ownership from an in-flight cancellation.
  if (action === 'status' && row.mail) next.revision = row.mail.revision
  const ready = await db.transaction('rw', db.reminders, db.deletion, async () => {
    if (await db.deletion.get('all')) return false
    const r = await db.reminders.get(row.id)
    if (!valid(r) || r?.mail?.revision !== row.mail?.revision) return false
    if (action !== 'status') await db.reminders.update(row.id, { mail: next })
    return true
  })
  if (!ready) return
  committedCancel = action === 'cancel'
  const check = await db.reminders.get(row.id)
  if (!check || check.mail?.revision !== next.revision || !valid(check)) return
  const fields: Record<string, string> = { action, id: next.id }
  if (adding)
    Object.assign(fields, {
      issued: String(Date.now()),
      at: String(row.at),
      title: row.title.replace(/\s+/g, ' ').trim(),
    })
  const result = await request(connection, fields)
  if (!result || !store.active() || store.get().settings.mail !== connection) return
  if (action === 'cancel' && result === 'waiting') return

  next.state = result === 'missing' && action === 'cancel' ? 'absent' : result
  return db.transaction('rw', db.reminders, db.deletion, async () => {
    if (await db.deletion.get('all')) return
    const r = await db.reminders.get(row.id)
    if (store.active() && r?.mail?.revision === next.revision && pendingMail(r.mail)) {
      if (action === 'status' && result === 'missing') return result
      await db.reminders.update(row.id, { mail: next })
      return next.state
    }
  })
}
