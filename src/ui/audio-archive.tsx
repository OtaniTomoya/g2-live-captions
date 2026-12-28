import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type RecordingInfo, type RecordingInterval, removeAudio } from '../audio/archive'
import { readPage } from '../audio/archive-pages'
import { archiveOrigin } from '../providers'
import { archiveWav } from '../stt/gemini-wav'
import { ArchiveManager } from './archive-manager'
import { CloudRecording, TransferStatus } from './cloud-recording'
import { Hint, Page, WarnCard } from './common'
import type { LiveSession } from './controller'
import { useEnv } from './env'

export function AudioControl({ live }: { live: LiveSession }) {
  const { controller, overlays } = useEnv()
  const token = live.audioConsent
  if (live.archiving)
    return (
      <>
        <TransferStatus live={live} />
        <ion-button expand="block" color="danger" onClick={() => void controller.stopAudioArchive?.()}>
          音声を保存中 ・ 保存を停止
        </ion-button>
      </>
    )
  return (
    <>
      <TransferStatus live={live} />
      {live.archiveFailed && (
        <WarnCard>音声の保存が途中で止まりました。空き容量と保存時間を確認してください。</WarnCard>
      )}
      {token && <CloudRecording key={token} token={token} />}
      {token && (
        <ion-button
          expand="block"
          fill="clear"
          onClick={async () => {
            const ok = await overlays.confirm({
              header: '音声を端末に保存しますか',
              message:
                (live.mic === 'phone' ? 'スマホ' : 'グラス') +
                'のマイクで、今からの音声を会話と一緒に保存します。音声認識の送信先は変わりません。録音できる場所で全員の同意を得た場合だけ開始し、参加者が増える前に停止してください。会話ごとに最大1時間、合計2時間まで。設定の「保存した音声」から削除できます。',
              confirm: '全員の同意を確認して開始',
            })
            if (ok && !controller.beginAudioArchive?.(token))
              overlays.toast('会話またはマイクの状態が変わりました。もう一度確認してください。', 'danger')
          }}
        >
          音声も保存する
        </ion-button>
      )}
    </>
  )
}

function useRecordings(id?: string) {
  const { db } = useEnv().store
  const [rows, set] = useState<RecordingInfo[] | null>()
  useLayoutEffect(() => {
    const sub = liveQuery(async () => {
      try {
        if (id) {
          const info = await db.audioInfo.get(id)
          return info ? [info] : []
        }
        const all = await db.audioInfo.toArray()
        const sessions = await db.sessions.bulkGet(all.map((x) => x.sessionId))
        return all
          .filter((x, i) => x.recovery || sessions[i]?.endedAt != null)
          .sort(
            (a, b) =>
              (b.recovery?.created ?? b.intervals[0]?.consentAt ?? 0) -
              (a.recovery?.created ?? a.intervals[0]?.consentAt ?? 0),
          )
      } catch {
        return null
      }
    }).subscribe({ next: set, error: () => set(null) })
    return () => sub.unsubscribe()
  }, [db, id])
  return rows
}
function DeleteAudio({ id }: { id: string }) {
  const { overlays, store } = useEnv()
  return (
    <ion-button
      color="danger"
      fill="clear"
      onClick={async () => {
        if (
          !(await overlays.confirm({
            header: id.startsWith('restored-') ? '端末の復元分を削除しますか' : 'この会話の音声を削除しますか',
            message: id.startsWith('restored-')
              ? '復元中なら中止します。保管先の音声は残ります。'
              : 'すべての録音区間を削除します。元に戻せません。文字起こしや要約は残ります。' +
                (archiveOrigin() ? 'クラウドに保管した録音は「保存した音声」で別途削除してください。' : ''),
            confirm: '音声を削除',
            destructive: true,
          }))
        )
          return
        try {
          await removeAudio(store.db, id)
          overlays.toast('音声を削除しました')
        } catch {
          overlays.toast('音声を削除できませんでした。', 'danger')
        }
      }}
    >
      音声を削除
    </ion-button>
  )
}
export function AudioSettings() {
  const playing = useRef<(() => void) | null>(null)
  const rows = useRecordings()
  return (
    <Page title="保存した音声" back={true}>
      <ArchiveManager />
      <Hint>
        会話中に「音声も保存する」で全員の同意を確認したときだけ、この端末に保存します。一時停止やマイクの変更で停止します。保存した会話から再生できます。会話を削除すると音声も消えます。
      </Hint>
      {rows === null ? (
        <WarnCard>音声を読み込めませんでした。</WarnCard>
      ) : !rows ? (
        <Hint>読み込み中…</Hint>
      ) : !rows.length ? (
        <Hint>終了した会話の音声はありません。</Hint>
      ) : (
        <ion-list inset={true}>
          {rows.map((r) =>
            r.recovery?.ready ? (
              <Player key={r.sessionId} info={r} playing={playing} />
            ) : (
              <ion-item key={r.sessionId}>
                <ion-label class="ion-text-wrap">
                  {r.recovery && '復元中または中断した録音 ・ '}
                  {new Date(r.recovery?.created ?? r.intervals[0]?.consentAt ?? 0).toLocaleString('ja-JP')}
                  <p>{Math.ceil(r.samples / 16000)}秒</p>
                </ion-label>
                <DeleteAudio id={r.sessionId} />
              </ion-item>
            ),
          )}
        </ion-list>
      )}
    </Page>
  )
}
export function SavedAudio({ id }: { id: string }) {
  const rows = useRecordings(id)
  const info = rows?.[0]
  if (rows === null) return <WarnCard>音声を読み込めませんでした。</WarnCard>
  return info?.sessionId === id ? <Player info={info} /> : null
}
function Player({ info, playing }: { info: RecordingInfo; playing?: { current: (() => void) | null } }) {
  const { nav, controller, store } = useEnv()
  const audio = useRef<HTMLAudioElement>(null)
  const cancel = useRef<() => void>(() => {})
  const [notice, set] = useState('')
  useLayoutEffect(() => {
    const stop = () => cancel.current()
    const page = audio.current?.closest('.ion-page')
    page?.addEventListener('ionViewWillLeave', stop)
    const off = nav.subscribe(stop)
    window.addEventListener('pagehide', stop)
    document.addEventListener('visibilitychange', stop)
    return () => {
      off()
      page?.removeEventListener('ionViewWillLeave', stop)
      window.removeEventListener('pagehide', stop)
      document.removeEventListener('visibilitychange', stop)
      stop()
    }
  }, [info.sessionId, nav])
  async function load(row: RecordingInterval, offset: number) {
    cancel.current()
    const el = audio.current
    const signal = controller.playbackSignal ?? controller.historySignal
    if (!el || document.hidden || signal?.aborted) return
    playing?.current?.()
    let active = true
    let url = ''
    const stop = () => {
      if (playing?.current === stop) playing.current = null
      active = false
      signal?.removeEventListener('abort', stop)
      if (url) {
        el.pause()
        el.removeAttribute('src')
        el.load()
        URL.revokeObjectURL(url)
      }
      el.hidden = true
      set('')
      cancel.current = () => {}
    }
    signal?.addEventListener('abort', stop)
    if (playing) playing.current = stop
    cancel.current = stop
    set('音声を準備中…')
    try {
      const pcm = await readPage(store.db.audioChunks, row, offset)
      if (!active) return
      const wav = await archiveWav(pcm)
      if (!active) return
      url = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }))
      el.src = url
      el.hidden = false
      set('再生ボタンを押してください。')
    } catch {
      if (active) {
        stop()
        set('音声を準備できませんでした。')
      }
    }
  }
  return (
    <ion-list inset={true}>
      <ion-list-header>{info.recovery ? '復元した音声' : '保存した音声'}</ion-list-header>
      {info.recovery && <Hint>保管先の受付日時 {new Date(info.recovery.created).toLocaleString('ja-JP')}</Hint>}
      <Hint>再生する部分を選んでください。音声は端末のスピーカーから流れることがあります。</Hint>
      {info.intervals.map((r, i) => (
        <ion-item key={r.interval}>
          <ion-label class="ion-text-wrap">
            {r.consentAt !== null && (
              <>
                {i + 1}回目　{new Date(r.consentAt).toLocaleTimeString('ja-JP')}から
              </>
            )}
            約{Math.ceil(r.samples / 16000)}秒{!r.complete && <p>途中までの保存です。</p>}
            <div>
              {Array.from({ length: Math.ceil(r.count / 30) }, (_, j) => (
                <ion-button key={j} fill="outline" onClick={() => void load(r, j * 30)}>
                  {j * 60}〜{Math.min((j + 1) * 60, Math.ceil(r.samples / 16000))}秒
                </ion-button>
              ))}
            </div>
          </ion-label>
        </ion-item>
      ))}
      {notice && <Hint>{notice}</Hint>}
      {/* biome-ignore lint/a11y/useMediaCaption: User recording. Available transcript is on the same page, without reliable track timing. */}
      <audio
        aria-label="保存した会話の音声"
        controls
        hidden
        ref={audio}
        style={{ width: '100%' }}
        onError={() => {
          if (audio.current?.hasAttribute('src')) set('この端末では再生できませんでした。')
        }}
      />
      <DeleteAudio id={info.sessionId} />
    </ion-list>
  )
}
