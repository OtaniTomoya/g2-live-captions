import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { containsCredential } from '../config'
import type { Mode } from '../modes'
import { voiceFile } from '../stt/model'
import { captureVoice } from '../stt/voice-capture'
import { saveVoice, scopeCurrent, voiceLifetime, voiceName } from '../voice-profiles'
import { evValue, Hint, Page } from './common'
import { useData, useEnv } from './env'
import { inTransition } from './nav'

type Label = { expiresAt?: number; id: string; name: string; self: boolean }
export function VoiceEnrollment({ generation }: { generation: string }) {
  const { modes, settings } = useData()
  const [selected, select] = useState(settings.activeModeId)
  const [busy, setBusy] = useState(false)
  const mode = modes.find((m) => m.id === selected) ?? modes[0]
  return (
    <Page title="登録した声" back={true}>
      <Hint>
        登録は選んだモードだけで使います。音声は保存せず、名前と声の特徴、同意した日時をこの端末に保存します。会話中に全員の同意を得て話者の推定を開始できます。
      </Hint>
      <ion-list inset={true}>
        <ion-item>
          <ion-select
            label="モード"
            value={mode?.id}
            disabled={busy}
            cancelText="キャンセル"
            okText="決定"
            data-testid="voice-mode"
            onionChange={(e: Event) => select(evValue(e))}
          >
            {modes.map((m, i) => (
              <ion-select-option key={m.id} value={m.id}>
                {i + 1}・{containsCredential(m.name, settings) ? '非表示' : m.name}
              </ion-select-option>
            ))}
          </ion-select>
        </ion-item>
      </ion-list>
      {mode ? (
        <Registrations key={mode.id} mode={mode} generation={generation} busy={busy} setBusy={setBusy} />
      ) : (
        <Hint>先にモードを作成してください。</Hint>
      )}
    </Page>
  )
}

function Registrations({
  mode,
  generation,
  busy,
  setBusy,
}: {
  mode: Mode
  generation: string
  busy: boolean
  setBusy: (value: boolean) => void
}) {
  const { settings, modes } = useData()
  const { store, nav, overlays, controller } = useEnv()
  const db = store.db
  const [profiles, list] = useState<Label[] | null>()
  const [draft, change] = useState('')
  const [status, say] = useState('')
  const pending = useRef<AbortController | null>(null)
  const stop = () => pending.current?.abort()
  const name = voiceName(draft, settings)
  const scope = { modeId: mode.id, modeName: mode.name, generation }
  const allowed =
    !!generation && !settings.privateMode && !containsCredential(mode.name, settings) && !!controller.reserveVoice
  useLayoutEffect(() => {
    const fail = () => {
      stop()
      list(null)
    }
    const watching = liveQuery(() =>
      db.voices
        .where({ modeId: mode.id })
        .toArray()
        .then((rows) =>
          rows.map(({ id, name, self, expiresAt }) => ({
            id,
            name,
            self,
            ...(expiresAt !== undefined && { expiresAt }),
          })),
        )
        .catch(() => null),
    ).subscribe({ next: (rows) => (rows ? list(rows) : fail()), error: fail })
    const off = nav.subscribe(stop)
    const hidden = () => {
      if (document.hidden) stop()
    }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('pagehide', stop)
    return () => {
      stop()
      off()
      watching.unsubscribe()
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('pagehide', stop)
    }
  }, [])
  useLayoutEffect(() => stop, [settings, mode.name])
  async function act(e: Event, self: boolean, row?: Label, remove = false, temporary = false) {
    const page = (e.currentTarget as Element).closest<HTMLElement>('.ion-page')
    if (!profiles || !page || pending.current || busy || document.hidden || !store.active() || inTransition(page))
      return
    let number = 1
    const names = new Set(profiles.map((p) => p.name))
    while (names.has('一時話者' + number)) number++
    const label = temporary ? '一時話者' + number : (row?.name ?? (self ? '自分' : name))
    if (!remove && (!allowed || !label || containsCredential(label, settings))) return
    const job = new AbortController()
    pending.current = job
    setBusy(true)
    say('')
    const signal = AbortSignal.any([
      job.signal,
      AbortSignal.timeout(360000),
      ...(controller.playbackSignal ? [controller.playbackSignal] : []),
    ])
    const active = () =>
      !signal.aborted && page.isConnected && !document.hidden && store.active() && store.get().settings === settings
    page.addEventListener('ionViewWillLeave', stop)
    let off: undefined | (() => void)
    let reservation: import('../stt/voice-capture').VoiceReservation | null | undefined
    let vector: Float32Array | undefined
    try {
      if (remove && row) {
        if (
          (await overlays.confirm({
            signal,
            header: 'この声を削除しますか',
            message: 'このモードから登録を削除します。元に戻せません。',
            confirm: '削除',
            destructive: true,
          })) &&
          active()
        ) {
          await db.voices.delete(row.id)
          say('登録を削除しました。')
        }
        return
      }
      if (!active() || !(await scopeCurrent(db, scope))) throw new Error()
      reservation = controller.reserveVoice?.(settings, signal)
      if (!reservation) return say('会話や翻訳などを終了してから登録してください。')
      const watch = liveQuery(() => scopeCurrent(db, scope).catch(() => false)).subscribe({
        next: (ok) => {
          if (!ok) job.abort()
        },
        error: () => job.abort(),
      })
      off = () => watch.unsubscribe()
      const who = '「' + (modes.indexOf(mode) + 1) + '・' + mode.name + '」の「' + label + '」'
      if (
        !(await overlays.confirm({
          signal,
          header: '声を登録するご本人へ',
          message:
            (temporary
              ? '名前を付けずに登録します。同意から30日間、このモードで話者推定を開始するたびに声の特徴を再利用します。期限後は使わず、アプリの起動中に削除します。時計を戻すと早く消えることがあります。'
              : '') +
            who +
            'としてスマホのマイクで声を収集します。「一人で話してください」と表示されるまで黙ってお待ちください。声の特徴はこの端末だけに保存し、いつでも削除できます。',
          confirm: '同意して開始',
        })) ||
        !active()
      )
        return
      const consentAt = Date.now()
      const consentTick = performance.now()
      say('話者モデルを準備中です。')
      const file = await db.voiceFiles.get(voiceFile.path)
      if (!file || !active() || !(await scopeCurrent(db, scope))) throw new Error()
      const target = self ? 90 : 15
      const answer = await captureVoice(
        file.bytes,
        self,
        signal,
        (v) => {
          if (active())
            say(
              v === 'quiet'
                ? '周囲の音を測っています。黙ってお待ちください。'
                : '一人で話してください。発話 ' + v + ' / ' + target + ' 秒',
            )
        },
        reservation.record,
      )
      if (typeof answer === 'string') return say(answer)
      vector = answer
      if (!active() || !(await scopeCurrent(db, scope))) throw new Error()
      say('')
      if (
        !(await overlays.confirm({
          signal,
          header: row ? '登録を置き換えますか' : '声の特徴を保存しますか',
          message: temporary
            ? who +
              'として声の特徴と同意日時をこの端末に保存します。音声は残りません。期限は' +
              new Date(consentAt + voiceLifetime).toLocaleString('ja-JP') +
              'です。'
            : who + 'の声の特徴と名前、同意日時をこの端末に保存します。音声は残りません。',
          confirm: row ? '置き換える' : '保存',
        }))
      )
        return
      await saveVoice(
        db,
        scope,
        {
          name: label,
          self,
          vector,
          consentAt,
          ...(temporary && { expiresAt: consentAt + voiceLifetime, consentTick }),
        },
        settings,
        active,
        row?.id,
      )
      change('')
      say('声を登録しました。')
    } catch {
      say(
        signal.aborted
          ? '操作を中止しました。'
          : '操作できませんでした。モードや登録内容を確認し、動作確認からやり直してください。',
      )
    } finally {
      reservation?.release()
      vector?.fill(0)
      off?.()
      page.removeEventListener('ionViewWillLeave', stop)
      pending.current = null
      setBusy(false)
    }
  }
  return (
    <>
      {profiles === null ? (
        <Hint>登録を読み込めません。画面を開き直してください。</Hint>
      ) : !profiles ? (
        <Hint>確認中</Hint>
      ) : (
        <>
          {settings.privateMode ? (
            <Hint>プライベートモード中は登録できません。</Hint>
          ) : !allowed ? (
            <Hint>モデルの動作確認とモード名を確認してください。</Hint>
          ) : (
            <Hint>
              静かな場所で、自分は90秒、ほかの人は15秒の発話が必要です。毎回、声を登録するご本人が許可してください。無音や小さすぎる声は数えません。本人確認には使えません。
            </Hint>
          )}
          <div role="status">{status && <Hint>{status}</Hint>}</div>
          {busy && (
            <ion-button expand="block" fill="outline" onClick={stop} data-testid="stop-voice">
              中止
            </ion-button>
          )}
          <ion-list inset={true}>
            {!profiles.some((p) => p.self) && (
              <ion-item
                button={true}
                data-testid="enroll-self"
                disabled={busy || !allowed}
                onClick={(e: Event) => void act(e, true)}
              >
                自分の声を登録
              </ion-item>
            )}
            <ion-item>
              <ion-input
                label="ほかの人の名前"
                data-testid="voice-name"
                value={draft}
                disabled={busy || !allowed}
                onionInput={(e: Event) => change(evValue(e))}
              />
            </ion-item>
            <ion-item
              button={true}
              data-testid="enroll-other"
              disabled={busy || !allowed || !name || profiles.some((p) => p.name === name)}
              onClick={(e: Event) => void act(e, false)}
            >
              ほかの人の声を登録
            </ion-item>
            <ion-item
              button={true}
              disabled={busy || !allowed}
              data-testid="enroll-temporary"
              onClick={(e: Event) => void act(e, false, undefined, false, true)}
            >
              ほかの人の声を無記名で登録（30日間）
            </ion-item>
          </ion-list>
          <Hint>
            無記名でも毎回ご本人の同意が必要です。登録したモードでのみ再利用し、同意から30日で期限が切れます。
          </Hint>
          {draft && !name && <Hint>「自分」以外の名前を80文字以内で入力してください。キーは使えません。</Hint>}
          {name && profiles.some((p) => p.name === name) && (
            <Hint>登録済みの名前です。別の名前を入力してください。</Hint>
          )}
          {profiles.map((row) => (
            <ion-list key={row.id} inset={true}>
              <ion-item>
                <ion-label class="ion-text-wrap">
                  {containsCredential(row.name, settings) ? '非表示' : row.name}
                  {row.expiresAt !== undefined && <p>無記名・期限 {new Date(row.expiresAt).toLocaleString('ja-JP')}</p>}
                </ion-label>
              </ion-item>
              {row.expiresAt === undefined && (
                <ion-item
                  button={true}
                  disabled={busy || !allowed || containsCredential(row.name, settings)}
                  onClick={(e: Event) => void act(e, row.self, row)}
                >
                  録り直す
                </ion-item>
              )}
              <ion-item
                button={true}
                disabled={busy}
                data-testid="delete-voice"
                onClick={(e: Event) => void act(e, row.self, row, true)}
              >
                <ion-label color="danger">登録を削除</ion-label>
              </ion-item>
            </ion-list>
          ))}
        </>
      )}
    </>
  )
}
