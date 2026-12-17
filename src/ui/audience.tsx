import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { AudienceFailure, type AudienceQuestion, invitation, type Presenter, present, type Room } from '../audience'
import { audienceRecord } from '../config'
import type { AudienceViewer } from '../lifecycle/audience-reader'
import { audienceOrigin } from '../providers'
import { evValue, Hint, Page } from './common'
import { useData, useEnv } from './env'

const ended = '受付は終了しています。終了を押して端末の情報を消してください。'
const denied = '専用キー、接続先、会場の期限を確認してください。'
const stale = '一覧を更新できませんでした。接続先と受付状況を確認してください。'
export function AudiencePage() {
  const { store, controller, nav, overlays, stackTab } = useEnv()
  const { settings } = useData()
  const origin = controller.demo ? undefined : audienceOrigin()
  const connection = settings.audience
  const [key, edit] = useState('')
  const [temporary, keep] = useState<{ saved: Presenter; room: Room }>()
  const [rows, show] = useState<AudienceQuestion[]>()
  const [message, say] = useState('')
  const [polling, setPolling] = useState(false)
  const [busy, setBusy] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const refresh = useRef<AbortController | null>(null)
  const tab = useRef(stackTab ?? nav.current()).current
  const room = temporary && temporary.saved === connection ? temporary.room : connection?.room
  const ready = !!connection && origin === connection.origin
  const displayed = useRef<Room | null>(null)
  const online =
    rows !== undefined && !!room && room.session === displayed.current?.session && room.code === displayed.current.code
  const image = useMemo(
    () => (ready && room ? invitation(connection.origin, room) : undefined),
    [connection, ready, room],
  )
  const current = () => store.get().settings
  const active = () => store.active() && nav.current() === tab && !document.hidden
  const viewer = useRef<AudienceViewer | null>(null)
  const closing = useRef<AudienceViewer | null>(null)
  function endedOnLens() {
    closing.current = viewer.current
    viewer.current?.update({ questions: [], state: 'closed' })
  }
  const [reading, setReading] = useState(false)
  const [issue, setIssue] = useState<'stale' | 'failed'>()
  const refreshed = useRef(-Infinity)
  const expired = () => performance.now() - refreshed.current >= 25000
  function outdated() {
    setIssue('stale')
    say(stale)
    viewer.current?.update({ questions: rows ?? [], state: 'stale' })
  }
  useLayoutEffect(() => {
    if (!online || !reading || closing.current) return
    const timer = setTimeout(
      () => {
        if (expired() && !closing.current) outdated()
      },
      Math.max(0, refreshed.current + 25000 - performance.now()),
    )
    return () => clearTimeout(timer)
  }, [rows, reading, online])
  const latest = useRef(act)
  useLayoutEffect(() => {
    latest.current = act
    if (closing.current && viewer.current === closing.current) {
      if (online && !busy) viewer.current.close()
      return
    }
    if (!online || !ready) viewer.current?.close()
    else
      viewer.current?.update({
        questions: rows,
        state: issue === 'stale' ? 'stale' : busy || polling ? 'busy' : (issue ?? 'ready'),
      })
  }, [online, ready, rows, polling, busy, issue, room, connection])

  function stop() {
    viewer.current?.close()
    setIssue(undefined)
    pending.current?.abort()
    refresh.current?.abort()
    pending.current = null
    refresh.current = null
    setPolling(false)
    setBusy(false)
    show(undefined)
    edit('')
    say('')
  }
  useLayoutEffect(() => {
    const suspend = () => {
      if (!active()) stop()
    }
    const off = nav.subscribe(suspend)
    window.addEventListener('pagehide', stop)
    document.addEventListener('visibilitychange', suspend)
    return () => {
      off()
      window.removeEventListener('pagehide', stop)
      document.removeEventListener('visibilitychange', suspend)
      stop()
    }
  }, [])
  useLayoutEffect(() => {
    if (!ready || !room || !online) return
    const timer = setInterval(async () => {
      if (!active() || pending.current || refresh.current) return
      const job = new AbortController()
      refresh.current = job
      setPolling(true)
      try {
        const result = await present(connection, { action: 'list', room }, job.signal, current)
        if (!job.signal.aborted && result.action === 'list') {
          setIssue(undefined)
          refreshed.current = performance.now()
          show(result.questions)
          say((old) => (old === stale ? '' : old))
        }
      } catch (err) {
        if (job.signal.aborted) return
        setIssue('stale')
        if (err instanceof AudienceFailure && err.status === 410) endedOnLens()
        if (err instanceof AudienceFailure && [410, 403].includes(err.status)) show(undefined)
        say(
          err instanceof AudienceFailure && err.status === 410
            ? ended
            : err instanceof AudienceFailure && err.status === 403
              ? denied
              : stale,
        )
      } finally {
        if (refresh.current === job) {
          refresh.current = null
          setPolling(false)
        }
      }
    }, 10000)
    return () => {
      clearInterval(timer)
      refresh.current?.abort()
      refresh.current = null
      setPolling(false)
    }
  }, [ready, room, online, connection])
  async function act(
    action: 'save' | 'forget' | 'remove' | 'start' | 'list' | 'answer' | 'close' | 'lens',
    id = '',
    fromLens = false,
  ) {
    if (!active() || pending.current || current().audience !== connection) return
    if (fromLens && refresh.current) return
    if ((fromLens || action === 'answer') && (issue === 'stale' || expired())) return outdated()
    refresh.current?.abort()
    refresh.current = null
    setPolling(false)
    const job = new AbortController()
    pending.current = job
    setBusy(true)
    say('')
    const { signal } = job
    const save = (next: Presenter | null) =>
      store.update((s) => {
        if (signal.aborted || !active() || s.audience !== connection) throw new Error()
        return { ...s, audience: next }
      })
    try {
      if (action === 'lens') {
        if (!online || !controller.openAudience || viewer.current || issue === 'stale') return
        if (
          !(await overlays.confirm({
            signal,
            header: 'グラスに質問を表示しますか？',
            message:
              'スクロールで読み進め、タップで回答済みにします。ダブルタップの後、5秒以内にもう一度ダブルタップすると受付が終了し、再開できません。長押しで表示だけを閉じます。',
            confirm: '表示する',
          }))
        )
          return
        if (signal.aborted || !active() || current().audience !== connection || !ready) return
        if (expired()) return outdated()
        const handle = controller.openAudience(
          { questions: rows, state: 'ready' },
          (kind, question) => {
            if (handle && viewer.current === handle) void latest.current(kind, question, true)
          },
          () => {
            closing.current = null
            viewer.current = null
            setReading(false)
          },
        )
        if (!handle) say('グラスの接続と使用状況を確認してください。')
        else {
          viewer.current = handle
          setReading(true)
        }
        return
      }
      if (action === 'forget') {
        if (!ready || !connection.room || online) return
        if (
          !(await overlays.confirm({
            signal,
            header: '端末の会場情報だけを削除しますか？',
            message:
              '専用キーは残ります。受付中の会場はこの端末から終了できなくなり、開始から最長12時間は質問を受け付けます。',
            confirm: '会場情報を削除',
            destructive: true,
          }))
        )
          return
        await save({ ...connection, room: null })
        say('端末の会場情報だけを削除しました。')
        return
      }
      if (action === 'remove') {
        if (
          !(await overlays.confirm({
            signal,
            header: '質問受付の設定を削除',
            message:
              '専用キーと参加コードを端末から削除します。受付中の会場は終了できなくなり、開始から最長12時間は質問を受け付けます。',
            confirm: '削除する',
            destructive: true,
          }))
        )
          return
        await save(null)
        keep(undefined)
        show(undefined)
        say('削除しました。')
        return
      }
      if (!origin) return
      if (action === 'save') {
        const parsed = audienceRecord.safeParse({ origin, apiKey: key.trim(), room: null })
        if (!parsed.success) {
          say('質問受付専用キーの形式を確認してください。')
          return
        }
        await save(parsed.data)
        edit('')
        say('保存しました。')
        return
      }
      if (!ready) return
      if (
        action === 'start' &&
        !(await overlays.confirm({
          signal,
          header: '質問の受付を開始しますか？',
          message:
            'コードを知る人は質問、名前、票数を閲覧できます。開始から最長12時間で終了し、終了から12時間後に削除します。サーバーの利用料がかかる場合があります。',
          confirm: '開始する',
        }))
      )
        return
      if (
        action === 'close' &&
        !fromLens &&
        !(await overlays.confirm({
          signal,
          header: '質問の受付を終了しますか？',
          message: '参加者はすぐに閲覧と投稿ができなくなります。再開はできません。',
          confirm: '終了する',
          destructive: true,
        }))
      )
        return
      if (signal.aborted || !active()) return
      if (action === 'start') {
        if (room) return
        const result = await present(connection, { action }, signal, current)
        if (signal.aborted || result.action !== 'start') return
        keep({ saved: connection, room: result.room })
        setIssue(undefined)
        refreshed.current = performance.now()
        displayed.current = result.room
        show([])
        try {
          await save({ ...connection, room: result.room })
          keep(undefined)
        } catch {
          say('会場情報を保存できませんでした。この画面を離れる前に受付を終了してください。')
        }
        return
      }
      if (!room) return
      const result = await present(
        connection,
        action === 'answer' ? { action, room, id } : { action, room },
        signal,
        current,
      )
      if (signal.aborted) return
      if (result.action === 'list') {
        setIssue(undefined)
        refreshed.current = performance.now()
        displayed.current = room
        show(result.questions)
      }
      if (result.action === 'answer') {
        setIssue(expired() ? 'stale' : undefined)
        show((old) => old?.filter((q) => q.id !== result.id))
        say('回答済みにしました。')
      }
      if (result.action === 'close') {
        endedOnLens()
        show(undefined)
        keep(undefined)
        try {
          if (connection.room) await save({ ...connection, room: null })
          say(
            connection.room
              ? '受付を終了しました。'
              : '受付を終了しました。端末の保存状態を確認できません。再起動後に会場が残っていたら、もう一度終了を押してください。',
          )
        } catch {
          say('受付は終了しました。端末の保存に失敗したため、もう一度終了を押してください。')
        }
      }
    } catch (error) {
      if (signal.aborted) return
      const status = error instanceof AudienceFailure ? error.status : 0
      if (action === 'answer' || action === 'close' || action === 'list')
        setIssue(action === 'list' || expired() || issue === 'stale' ? 'stale' : 'failed')
      if (status === 410) endedOnLens()
      if (status === 410 || status === 403) show(undefined)
      if (action === 'save' || action === 'remove' || action === 'forget') say('設定を保存できませんでした。')
      else if (status === 410) say(ended)
      else if (status === 403) say(denied)
      else if (status === 429) say('混み合っています。しばらくしてからお試しください。')
      else if (action === 'start') say('開始を確認できませんでした。作成された会場は12時間後に自動で終了します。')
      else say('操作を確認できませんでした。通信環境を確認して再試行してください。')
    } finally {
      if (pending.current === job) {
        pending.current = null
        setBusy(false)
      }
    }
  }
  return (
    <Page title="質問受付" back>
      <Hint>参加コードを知る人に質問、任意の名前、票数が公開されます。個人情報や秘密の情報は扱わないでください。</Hint>
      {!origin ? (
        <Hint>質問受付専用のサーバーを登録した個人用ビルドで利用できます。</Hint>
      ) : (
        <Hint>接続先　{origin}</Hint>
      )}
      {ready && !room && (
        <Hint>
          開始中に画面を離れた場合も、受付が始まっていることがあります。参加コードが表示されなかった会場は開始から12時間後に自動で終了します。
        </Hint>
      )}
      {temporary && temporary.saved === connection && (
        <Hint>会場情報は未保存です。この画面を離れる前に受付を終了してください。</Hint>
      )}
      {message && (
        <p role="status" class="ion-padding-horizontal">
          {message}
        </p>
      )}
      <ion-list inset={true}>
        {origin && !connection && (
          <>
            <ion-item>
              <ion-input
                label="質問受付専用キー"
                labelPlacement="stacked"
                type="password"
                autocomplete="off"
                data-testid="qa-key"
                disabled={busy}
                value={key}
                onionInput={(e: Event) => edit(evValue(e))}
              />
            </ion-item>
            <ion-item>
              <ion-button disabled={busy} data-testid="qa-save" onClick={() => void act('save')}>
                専用キーを保存
              </ion-button>
            </ion-item>
          </>
        )}
        {ready && !room && (
          <ion-item>
            <ion-button data-testid="qa-start" disabled={busy} onClick={() => void act('start')}>
              受付を開始
            </ion-button>
          </ion-item>
        )}
        {ready && room && (
          <>
            {online && (
              <ion-item>
                <ion-label class="ion-text-wrap">
                  <h2>参加コード　{room.code}</h2>
                  <p>{origin}/join</p>
                  {image ? (
                    <img width="240" style={{ maxWidth: '100%', height: 'auto' }} src={image} alt="参加用QRコード" />
                  ) : (
                    <p>QRコードを表示できません。参加コードをお伝えください。</p>
                  )}
                </ion-label>
              </ion-item>
            )}
            <ion-item>
              <ion-button data-testid="qa-list" disabled={busy} onClick={() => void act('list')}>
                {online ? '更新' : '受付に再接続'}
              </ion-button>
              <ion-button data-testid="qa-close" disabled={busy} color="danger" onClick={() => void act('close')}>
                受付を終了
              </ion-button>
            </ion-item>
            {!online && connection.room && (
              <ion-item>
                <ion-button
                  fill="clear"
                  color="danger"
                  data-testid="qa-forget"
                  disabled={busy}
                  onClick={() => void act('forget')}
                >
                  端末の会場情報だけを削除
                </ion-button>
              </ion-item>
            )}
            {online && controller.openAudience && (
              <ion-item>
                <ion-button
                  data-testid="qa-lens"
                  disabled={busy || (!reading && issue === 'stale')}
                  onClick={() => (reading ? viewer.current?.close() : void act('lens'))}
                >
                  {reading ? 'グラスの表示を閉じる' : 'グラスに質問を表示'}
                </ion-button>
              </ion-item>
            )}
            {online && <ion-list-header>質問（票数順・10秒ごとに更新）</ion-list-header>}
            {online && rows?.length === 0 && <ion-item>受付中の質問はありません。</ion-item>}
            {online &&
              rows?.map((q) => (
                <ion-item key={q.id}>
                  <ion-label class="ion-text-wrap">
                    <h2>{q.text}</h2>
                    <p>
                      {q.votes}票　{q.name || '匿名'}
                    </p>
                    <ion-button
                      data-testid="qa-answer"
                      disabled={busy || issue === 'stale'}
                      onClick={() => void act('answer', q.id)}
                    >
                      回答済みにする
                    </ion-button>
                  </ion-label>
                </ion-item>
              ))}
          </>
        )}
        {connection && !ready && <ion-item>保存済みの接続先が使えません。設定を削除して再登録してください。</ion-item>}
        {connection && (
          <ion-item>
            <ion-button
              fill="clear"
              color="danger"
              data-testid="qa-remove"
              disabled={busy}
              onClick={() => void act('remove')}
            >
              設定を削除
            </ion-button>
          </ion-item>
        )}
      </ion-list>
    </Page>
  )
}
