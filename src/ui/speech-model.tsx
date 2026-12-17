import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { checkLocal } from '../stt/local'
import { checkSpace, DeliveryError, installModel, modelFiles, removeModel, revision, SpaceError } from '../stt/model'
import { Hint, Page } from './common'
import { useData, useEnv } from './env'

export function ModelPage() {
  const { store, nav, controller, overlays } = useEnv()
  const { settings } = useData()
  const [saved, setSaved] = useState<string>()
  const [low, setLow] = useState(false)
  async function recheck() {
    if (pending.current || !store.active() || document.hidden) return
    const job = new AbortController()
    pending.current = job
    setBusy('check')
    try {
      await checkSpace(AbortSignal.any([job.signal, AbortSignal.timeout(5000)]))
      if (job.signal.aborted) return
      setLow(false)
      say('')
    } catch (e) {
      if (!job.signal.aborted && !(e instanceof SpaceError)) say('空き容量を確認できませんでした。')
    } finally {
      pending.current = null
      setBusy(undefined)
    }
  }
  const [message, say] = useState('')
  const [busy, setBusy] = useState<'get' | 'delete' | 'check' | 'probe'>()
  const pending = useRef<AbortController | null>(null)
  const cancel = () => pending.current?.abort()
  useLayoutEffect(() => {
    const tab = nav.current()
    const stop = nav.subscribe(() => {
      if (tab !== nav.current()) cancel()
    })
    const hidden = () => {
      if (document.hidden) cancel()
    }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('pagehide', cancel)
    const error = () => {
      setSaved(undefined)
      say('保存状態を確認できません。画面を開き直してください。')
    }
    const sub = liveQuery(() =>
      store.db.speechModel
        .get('state')
        .then(async (row) => {
          if (row?.revision !== revision) return row?.revision ?? ''
          const paths = await store.db.speechFiles.toCollection().primaryKeys()
          return modelFiles.every((f) => paths.includes(f.path)) ? revision : 'incomplete'
        })
        .catch(() => null),
    ).subscribe({
      next: (value) => (value === null ? error() : setSaved(value)),
      error,
    })
    return () => {
      stop()
      sub.unsubscribe()
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('pagehide', cancel)
      cancel()
    }
  }, [])
  useLayoutEffect(() => {
    if (settings.privateMode) cancel()
  }, [settings.privateMode])
  async function action(remove: boolean, probe = false) {
    if (pending.current || !store.active() || document.hidden || (!remove && !probe && settings.privateMode)) return
    const job = new AbortController()
    pending.current = job
    setBusy(probe ? 'probe' : remove ? 'delete' : 'get')
    say('')
    const exit = controller.historySignal
    const signal = exit ? AbortSignal.any([job.signal, exit]) : job.signal
    try {
      if (probe) {
        say('端末内で動作を確認中')
        const ms = await checkLocal(store.db, signal)
        if (!signal.aborted) say('読み込みと無音の処理が完了しました（' + (ms / 1000).toFixed(1) + '秒）。')
      } else if (remove) {
        if (
          !(await overlays.confirm({
            header: 'モデルを削除しますか',
            message: 'もう一度使うには再取得が必要です。会話や接続先は残ります。',
            confirm: '削除',
          }))
        )
          return
        if (!store.active() || signal.aborted) return
        await removeModel(store.db)
        say('')
      } else {
        say('取得を準備中')
        await installModel(store.db, signal, (n) =>
          say(n === modelFiles.length ? '保存中' : n + ' / ' + modelFiles.length + ' ファイルを確認済み'),
        )
        say('')
      }
    } catch (e) {
      if (e instanceof SpaceError) setLow(true)
      say(
        signal.aborted || (e instanceof DOMException && e.name === 'AbortError')
          ? '操作を中止しました。'
          : probe
            ? '端末内で処理できませんでした。モデルを再取得するか、アプリを再起動してください。'
            : e instanceof SpaceError
              ? ''
              : e instanceof DeliveryError || (e instanceof DOMException && e.name === 'TimeoutError')
                ? 'モデルを取得できませんでした。通信環境や配布元への接続を確認してください。'
                : remove
                  ? '削除できませんでした。もう一度お試しください。'
                  : '保存できませんでした。空き容量を確認して再試行してください。',
      )
    } finally {
      pending.current = null
      setBusy(undefined)
    }
  }
  return (
    <Page title="音声認識モデル" back={true}>
      <ion-list inset={true}>
        <ion-item>
          <ion-label>
            Whisper Tiny（多言語）
            <p>
              {saved === undefined
                ? '確認中'
                : saved === 'incomplete'
                  ? '一部のファイルがありません。再取得してください'
                  : saved === revision
                    ? '保存済み'
                    : saved
                      ? '旧版を保存済み'
                      : '未取得'}
              ・約44 MB
            </p>
          </ion-label>
        </ion-item>
      </ion-list>
      <Hint>
        Hugging Face
        と転送先の配信サーバーから取得します。取得時に音声やキーは送りません。保存しても現在の音声認識の接続先は変わりません。
      </Hint>
      <Hint>
        約90
        MBの空きを確保し、この画面を開いたままお待ちください。スマホの空き容量によっては保存後に消えることがあります。
      </Hint>
      {settings.privateMode ? (
        <Hint>プライベートモード中は取得できません。</Hint>
      ) : !crypto.subtle ? (
        <Hint>この環境ではモデルの安全性を確認できないため取得できません。</Hint>
      ) : null}
      <ion-list inset={true}>
        {saved === revision && busy !== 'probe' && (
          <ion-item button={true} disabled={!!busy} data-testid="probe-model" onClick={() => void action(false, true)}>
            <ion-label>
              端末内で動作を確認<p>無音で試します。マイクや外部サービスは使いません。</p>
            </ion-label>
          </ion-item>
        )}
        {busy === 'get' || busy === 'probe' ? (
          <ion-item button={true} data-testid="cancel-model" onClick={cancel}>
            {busy === 'probe' ? '確認を中止' : '取得を中止'}
          </ion-item>
        ) : (
          <ion-item
            button={true}
            disabled={low || saved === undefined || !!busy || settings.privateMode || !crypto.subtle}
            data-testid="get-model"
            onClick={() => void action(false)}
          >
            {saved ? 'モデルを再取得' : 'モデルを取得'}
          </ion-item>
        )}
        {low && (
          <ion-item button={true} disabled={!!busy} data-testid="recheck-model" onClick={() => void recheck()}>
            空き容量を再確認
          </ion-item>
        )}
        {saved && (
          <ion-item button={true} disabled={!!busy} data-testid="remove-model" onClick={() => void action(true)}>
            <ion-label color="danger">モデルを削除</ion-label>
          </ion-item>
        )}
      </ion-list>
      {low && <Hint>空き容量が足りません。約90 MB以上の空きを確保してください。</Hint>}
      <div role="status">{message && <Hint>{message}</Hint>}</div>
    </Page>
  )
}
