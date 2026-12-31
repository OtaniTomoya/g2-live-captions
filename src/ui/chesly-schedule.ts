import { liveQuery } from 'dexie'
import { type DailyLedger, readDaily } from '../chesly-daily'
import { runDaily, runDigest } from '../chesly-run'
import { bindDashboard } from '../dashboard-refresh'
import { localDay } from '../db'
import { type DigestLedger, readDigest } from '../digest-ledger'
import { morningDay } from '../digest-wire'
import { digestOrigin } from '../providers'
import type { Env } from './env'

export function dailyIdle({ controller, store, translate }: Env) {
  const state = controller.getState()
  const tr = translate?.getTranslateState()
  return (
    store.active() &&
    !state.live &&
    !state.selfCheck &&
    !state.selfCheckStopping &&
    !state.micCloseError &&
    !tr?.busy &&
    !tr?.closeError &&
    !tr?.running &&
    !store.get().pendingAI
  )
}
export function dailyStatus(last: NonNullable<DailyLedger['last']>) {
  return (
    last.day +
    ' ・ ' +
    { unknown: '実行中または結果不明', skipped: '取得・確認に失敗', partial: '一部のみ確認', completed: '確認完了' }[
      last.outcome
    ] +
    ' ・ ' +
    last.added +
    '件追加'
  )
}
// Dexie suppresses AbortError in liveQuery. Surface an interrupted read to
// subscribers so the next foreground tick can establish a fresh subscription.
export function digestQuery(db: Parameters<typeof readDigest>[0]) {
  return liveQuery(() =>
    readDigest(db).catch(() => {
      throw Error('digest read failed')
    }),
  )
}
export function watchDaily(env: Env) {
  const { controller, store, translate, overlays } = env
  if (controller.demo || !controller.askPhone) return
  const get = () => store.get().settings
  let tail = Promise.resolve()
  function enqueue<T>(work: () => Promise<T>) {
    const next = tail.then(work)
    tail = next.then(
      () => {},
      () => {},
    )
    return next
  }
  return bindDashboard(controller, get, store.subscribe, (life) => {
    const settings = get()
    if (!settings.chesly || settings.privateMode) return
    let row: DailyLedger | undefined
    let job: AbortController | undefined
    let attempted = ''
    const current = () => !life.aborted && !document.hidden && get() === settings && dailyIdle(env)
    function stop() {
      job?.abort()
      job = undefined
    }
    function sync() {
      if (!current() || !row?.grant) {
        stop()
        attempted = ''
        return
      }
      const day = localDay(Date.now())
      const generation = row.generation
      const key = generation + day
      if (attempted === key) return
      stop()
      attempted = key
      if (row.last && row.last.day >= day) return
      job = new AbortController()
      const signal = job.signal
      const valid = () => !signal.aborted && current()
      void enqueue(() =>
        runDaily({
          db: store.db,
          settings,
          generation,
          signal,
          current: valid,
          verify: () => store.verifyChesly(settings, null),
          ask: (r, s) => controller.askPhone!(r, s),
        }),
      )
        .then((last) => {
          if (valid() && !last && row?.generation === generation && (!row.last || row.last.day < day))
            overlays.toast('自動登録の許可や保存済みの設定を確認してください。', 'danger')
          if (valid() && last)
            overlays.toast(
              '受信箱のやること ・ ' + dailyStatus(last),
              last.outcome === 'completed' ? 'success' : 'medium',
            )
        })
        .catch(() => {
          if (valid()) overlays.toast('受信箱の自動登録を確認できません。設定で結果を確認してください。', 'danger')
        })
    }
    const sub = liveQuery(() => readDaily(store.db)).subscribe({
      next: (value) => {
        row = value
        sync()
      },
      error: () => {
        row = undefined
        stop()
        if (current()) overlays.toast('受信箱の自動登録設定を読み込めません。', 'danger')
      },
    })
    const service = settings.digest?.connection
    let digest: DigestLedger | undefined
    let sending: AbortController | undefined
    let attempt = ''
    let retry = false
    let reconnect = false
    const ready = () => service && service.origin === digestOrigin() && current()
    function mail() {
      if (!ready() || !digest?.grant || !service) {
        sending?.abort()
        attempt = ''
        return
      }
      const now = Date.now()
      const day = morningDay(service.zone, now)
      const { generation, last } = digest
      if (
        !day ||
        attempt === generation + day ||
        (last && (last.day >= day || now - last.cutoff < (last.outcome === 'reset' ? 24 : 18) * 3600000))
      )
        return
      sending?.abort()
      retry = false
      attempt = generation + day
      sending = new AbortController()
      const signal = sending.signal
      const valid = () => !signal.aborted && !!ready() && digest?.generation === generation
      void enqueue(() =>
        runDigest({
          db: store.db,
          settings,
          generation,
          signal,
          current: valid,
          verify: () => store.verifyChesly(settings, null),
          ask: (r, s) => controller.askPhone!(r, s),
        }),
      )
        .then((outcome) => {
          if (valid() && !outcome) retry = true
          if (valid())
            overlays.toast(
              outcome === 'accepted' ? '朝メールを受け付けました。' : '朝メールの設定と実行結果を確認してください。',
              outcome === 'accepted' ? 'success' : 'medium',
            )
        })
        .catch(() => {
          if (valid()) retry = true
          if (valid()) overlays.toast('朝メールの実行結果を確認できません。', 'danger')
        })
    }
    const subscribeMail = () =>
      service
        ? digestQuery(store.db).subscribe({
            next: (value) => {
              if (value?.generation !== digest?.generation) sending?.abort()
              digest = value
              mail()
            },
            error: () => {
              sending?.abort()
              reconnect = true
              digest = undefined
              if (current()) overlays.toast('朝メールの許可を読み込めません。', 'danger')
            },
          })
        : undefined
    let email = subscribeMail()
    const both = () => {
      sync()
      mail()
    }
    const off = controller.subscribe(both)
    const detach = translate?.subscribe(both)
    const release = store.subscribe(both)
    const timer = window.setInterval(() => {
      if (life.aborted) return
      if (reconnect) {
        email?.unsubscribe()
        reconnect = false
        email = subscribeMail()
      }
      if (retry) attempt = ''
      both()
    }, 60000)
    life.addEventListener(
      'abort',
      () => {
        stop()
        sending?.abort()
        email?.unsubscribe()
        sub.unsubscribe()
        off()
        detach?.()
        release()
        window.clearInterval(timer)
      },
      { once: true },
    )
  })
}
