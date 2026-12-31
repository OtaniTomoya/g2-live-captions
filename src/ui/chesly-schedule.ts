import { liveQuery } from 'dexie'
import { type DailyLedger, readDaily } from '../chesly-daily'
import { runDaily } from '../chesly-run'
import { bindDashboard } from '../dashboard-refresh'
import { localDay } from '../db'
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
export function watchDaily(env: Env) {
  const { controller, store, translate, overlays } = env
  if (controller.demo || !controller.askPhone) return
  const get = () => store.get().settings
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
      void runDaily({
        db: store.db,
        settings,
        generation,
        signal,
        current: valid,
        verify: () => store.verifyChesly(settings, null),
        ask: (r, s) => controller.askPhone!(r, s),
      })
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
    const off = controller.subscribe(sync)
    const detach = translate?.subscribe(sync)
    const release = store.subscribe(sync)
    const timer = window.setInterval(sync, 60000)
    life.addEventListener(
      'abort',
      () => {
        stop()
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
