import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type LocalLanguage, localLanguages } from '../config'
import { checkLocal } from '../stt/local'
import { checkSpace, DeliveryError, installModel, modelStore, removeModel, SpaceError } from '../stt/model'
import { checkVoice } from '../stt/voice-model'
import { evValue, Hint, Page } from './common'
import { useData, useEnv } from './env'
import { VoiceEnrollment } from './voice-enrollment'

export function ModelPage({ voice = false }: { voice?: boolean }) {
  const { store, nav, controller, overlays } = useEnv()
  const { state, files, manifest: modelFiles, revision } = modelStore(store.db, voice)
  const [passed, mark] = useState<string>()
  const [generation, track] = useState<string>()
  const { settings } = useData()
  const [language, setLanguage] = useState<LocalLanguage>(settings.localSpeech ?? settings.fallbackSpeech ?? 'ja')
  async function choose(value: LocalLanguage | null, fallback = false) {
    if (busy || pending.current || document.hidden || !store.active()) return
    const release = controller.holdStarts?.('handoff')
    if (!release) return say('会話や翻訳などを終了してから変更してください。')
    setBusy('save')
    try {
      if (
        fallback &&
        value &&
        !(await overlays.confirm({
          header: '切断時に端末内で認識しますか',
          message:
            '接続が戻ると新しい音声を自動で外部に送ります。再接続中も料金がかかる場合があります。端末内で認識した音声は送りません。',
          confirm: '自動で切り替える',
        }))
      )
        return
      if (
        !fallback &&
        !value &&
        !(await overlays.confirm({
          header: '外部の音声認識に戻しますか',
          message: '次の録音から選択した接続先に音声を送ります。認識料金がかかる場合があります。',
          confirm: '外部の認識に戻す',
        }))
      )
        return
      if (document.hidden || !store.active()) return
      await store.update((s) => {
        if (s !== settings) throw new Error()
        return { ...s, localSpeech: fallback ? null : value, fallbackSpeech: fallback ? value : null }
      })
      say(
        fallback
          ? value
            ? '自動切り替えを有効にしました。'
            : '自動切り替えを解除しました。'
          : value
            ? '端末内で認識します。'
            : '外部の音声認識に戻しました。',
      )
    } catch {
      say('設定を保存できませんでした。画面を開き直してください。')
    } finally {
      release()
      setBusy(undefined)
    }
  }
  const [saved, setSaved] = useState<string>()
  const [low, setLow] = useState(false)
  async function recheck() {
    if (pending.current || !store.active() || document.hidden) return
    const job = new AbortController()
    pending.current = job
    setBusy('check')
    try {
      await checkSpace(AbortSignal.any([job.signal, AbortSignal.timeout(5000)]), voice)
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
  const [busy, setBusy] = useState<'get' | 'delete' | 'check' | 'probe' | 'save'>()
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
      state
        .get('state')
        .then(async (row) => {
          if (row?.revision !== revision) return { value: row?.revision ?? '', generation: undefined }
          const paths = await files.toCollection().primaryKeys()
          return {
            value: modelFiles.every((f) => paths.includes(f.path)) ? revision : 'incomplete',
            generation: 'generation' in row && typeof row.generation === 'string' ? row.generation : undefined,
          }
        })
        .catch(() => null),
    ).subscribe({
      next: (result) => {
        if (!result) return error()
        track(result.generation)
        setSaved(result.value)
      },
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
    if (probe) mark(undefined)
    setBusy(probe ? 'probe' : remove ? 'delete' : 'get')
    say('')
    const exit = controller.historySignal
    const host = voice && !remove ? controller.playbackSignal : undefined
    const signal = AbortSignal.any([job.signal, ...(exit ? [exit] : []), ...(host ? [host] : [])])
    try {
      if (probe) {
        say('端末内で動作を確認中')
        if (voice) {
          const checked = await checkVoice(store.db, signal)
          if (!signal.aborted) mark(checked)
          say('')
          return
        }
        const ms = await checkLocal(store.db, signal)
        if (!signal.aborted) say('読み込みと無音の処理が完了しました（' + (ms / 1000).toFixed(1) + '秒）。')
      } else if (remove) {
        if (
          !(await overlays.confirm({
            header: 'モデルを削除しますか',
            message: voice
              ? 'すべてのモードに登録した声も削除します。もう一度使うには再取得が必要です。'
              : 'もう一度使うには再取得が必要です。会話や接続先は残ります。',
            confirm: '削除',
          }))
        )
          return
        if (!store.active() || signal.aborted) return
        await removeModel(store.db, voice)
        say('')
      } else {
        say('取得を準備中')
        await installModel(
          store.db,
          signal,
          (n) => say(n === modelFiles.length ? '保存中' : n + ' / ' + modelFiles.length + ' ファイルを確認済み'),
          voice,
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
    <Page title={voice ? '声の登録' : '音声認識モデル'} back={true}>
      <ion-list inset={true}>
        <ion-item>
          <ion-label>
            {voice ? 'WeSpeaker ResNet34' : 'Whisper Tiny（多言語）'}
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
              {voice ? '・約28 MB' : '・約44 MB'}
            </p>
          </ion-label>
        </ion-item>
      </ion-list>
      {voice ? (
        <>
          <Hint>
            話者の声の特徴を調べるモデルをこの端末に保存します。取得時に約28
            MBの通信が発生します。通信料がかかる場合があります。
          </Hint>
          <Hint>声を登録するには、先に端末内で動作を確認してください。</Hint>
          <ion-list inset={true}>
            <ion-item
              button={true}
              detail={true}
              disabled={!!busy}
              data-testid="voice-profiles"
              onClick={() =>
                nav.push(
                  <VoiceEnrollment generation={saved === revision && passed === generation ? (passed ?? '') : ''} />,
                )
              }
            >
              声の登録・削除
            </ion-item>
          </ion-list>
          {saved === revision && passed && passed === generation && (
            <Hint>端末内で合成音の処理が完了しました。話者の判定精度は確認していません。</Hint>
          )}
        </>
      ) : (
        <>
          {' '}
          <ion-list inset={true}>
            <ion-list-header>
              <ion-label>常に端末内で音声認識</ion-label>
            </ion-list-header>
            <ion-item>
              <ion-select
                label="話す言語"
                data-testid="local-language"
                value={language}
                disabled={!!busy}
                cancelText="キャンセル"
                okText="決定"
                onionChange={(e: Event) => {
                  const code = evValue(e)
                  if (Object.hasOwn(localLanguages, code)) setLanguage(code as LocalLanguage)
                }}
              >
                {Object.entries(localLanguages).map(([code, label]) => (
                  <ion-select-option key={code} value={code}>
                    {label}
                  </ion-select-option>
                ))}
              </ion-select>
            </ion-item>
            <ion-item
              button={true}
              data-testid="use-local"
              disabled={!!busy || saved !== revision || settings.localSpeech === language}
              onClick={() => void choose(language)}
            >
              {settings.localSpeech === language
                ? 'この言語で設定済み'
                : settings.localSpeech
                  ? '話す言語を保存'
                  : '端末内で認識する'}
            </ion-item>
            {!settings.localSpeech && (
              <>
                <ion-item
                  button={true}
                  data-testid="use-fallback"
                  disabled={!!busy || saved !== revision || settings.fallbackSpeech === language}
                  onClick={() => void choose(language, true)}
                >
                  <ion-label>
                    切断時だけ端末内で認識する<p>再接続後は外部への音声送信と課金が自動で再開します。</p>
                  </ion-label>
                </ion-item>
                {settings.fallbackSpeech && (
                  <ion-item
                    button={true}
                    disabled={!!busy}
                    data-testid="disable-fallback"
                    onClick={() => void choose(null, true)}
                  >
                    自動切り替えを解除
                  </ion-item>
                )}
              </>
            )}
            {settings.localSpeech && (
              <ion-item button={true} data-testid="use-cloud" disabled={!!busy} onClick={() => void choose(null)}>
                外部の音声認識に戻す
              </ion-item>
            )}
          </ion-list>
          <Hint>
            {settings.localSpeech
              ? '現在は端末内（' +
                localLanguages[settings.localSpeech] +
                '）です。モデルを削除しても外部には切り替わりません。'
              : settings.fallbackSpeech
                ? '切断時は端末内（' +
                  localLanguages[settings.fallbackSpeech] +
                  '）で認識します。字幕・会話・翻訳が対象です。モデルを削除すると切り替えられません。'
                : '現在は外部の音声認識を使う設定です。モデルを取得してから切り替えられます。'}
          </Hint>
          <Hint>
            端末内では話す言語を固定し、発話が確定してから字幕を表示します。音声は送りません。翻訳や会話サポートなどを使うと、文字がAIなどに送られ、料金がかかる場合があります。
          </Hint>
        </>
      )}
      <Hint>
        Hugging Face
        と転送先の配信サーバーから取得します。取得時に音声やキーは送りません。保存しても現在の音声認識の接続先は変わりません。
      </Hint>
      <Hint>
        約{voice ? 56 : 90}{' '}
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
              端末内で動作を確認<p>{voice ? '合成音' : '無音'}で試します。マイクや外部サービスは使いません。</p>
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
      {low && <Hint>空き容量が足りません。約{voice ? 56 : 90} MB以上の空きを確保してください。</Hint>}
      <div role="status">{message && <Hint>{message}</Hint>}</div>
    </Page>
  )
}
