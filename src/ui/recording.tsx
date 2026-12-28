import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { containsCredential } from '../config'
import { unsafeTranscript } from '../glasses/text'
import { keyWarning } from '../import-session'
import type { Mode } from '../modes'
import {
  prepareRecording,
  type Recording,
  recordingBase,
  recordingLanguage,
  transcribeRecording,
  UnsafeRecordingText,
} from '../recording'
import { evChecked, evValue, Hint, WarnCard } from './common'
import { useData, useEnv } from './env'
import { useTextPicker } from './files'

export function useRecording(
  mode: Mode | undefined,
  signal: AbortSignal | undefined,
  blocked: boolean,
  accept: (text: string, context: import('../stt/hosted-tags').SpeechContext[]) => void,
) {
  const { store, nav, stackTab, controller } = useEnv()
  const exit = controller.historySignal
  const { settings } = useData()
  const providers = settings.sttProviders.filter((r) => recordingLanguage(r, settings))
  const [id, select] = useState('')
  const provider = providers.find((r) => r.id === id)
  const [ready, stage] = useState<{ audio: Recording; name: string }>()
  const [consent, agree] = useState(false)
  const [progress, show] = useState('')
  const [error, report] = useState('')
  const active = useRef<AbortController | null>(null)
  const clear = () => {
    active.current?.abort()
    active.current = null
    stage(undefined)
    agree(false)
    show('')
  }
  useLayoutEffect(() => {
    const reset = () => {
      if (active.current || ready) report('録音の取り込みを中止しました。もう一度選んでください。')
      clear()
    }
    signal?.addEventListener('abort', reset)
    exit?.addEventListener('abort', reset)
    return () => {
      signal?.removeEventListener('abort', reset)
      exit?.removeEventListener('abort', reset)
      active.current?.abort()
    }
  }, [signal, ready, exit])
  useLayoutEffect(() => {
    clear()
  }, [settings, id, mode?.id, mode?.name, blocked])
  const valid = () =>
    !controller.demo &&
    !exit?.aborted &&
    !!provider &&
    !!mode &&
    !blocked &&
    !!signal &&
    !signal.aborted &&
    !document.hidden &&
    store.active() &&
    nav.current() === stackTab &&
    settings === store.get().settings &&
    !settings.privateMode &&
    store.get().modes.some((m) => m.id === mode.id && m.name === mode.name && !m.noSave)
  const locked = !!progress || !!ready
  const { picker, control } = useTextPicker(
    'import-audio-file',
    signal,
    locked || blocked || !mode || !provider,
    async (file) => {
      if (!valid() || active.current || ready || !signal) return
      const job = new AbortController()
      active.current = job
      show('端末内で録音を確認中…')
      report('')
      try {
        const audio = await prepareRecording(file, AbortSignal.any([signal, job.signal]))
        if (valid() && active.current === job)
          stage({ audio, name: containsCredential(file.name, settings) ? '選択した録音' : file.name })
      } catch {
        if (active.current === job)
          report('録音を読み込めません。長さと形式を確認し、必要なら別の形式でお試しください。')
      } finally {
        if (active.current === job) {
          active.current = null
          show('')
        }
      }
    },
    '.m4a,.mp4,.wav,.mp3,.webm,.ogg,.opus,.flac,.aac',
  )
  async function send() {
    if (!ready || !consent || !provider || !signal || !valid() || active.current) return
    const job = new AbortController()
    active.current = job
    const current = () => active.current === job && valid()
    show('録音を文字起こし中…')
    report('')
    agree(false)
    try {
      let context: import('../stt/hosted-tags').SpeechContext[] = []
      const text = await transcribeRecording(
        ready.audio,
        provider,
        settings,
        AbortSignal.any([signal, job.signal]),
        current,
        (items) => {
          context = items
        },
      )
      if (!current()) return
      if (unsafeTranscript(text, settings)) report(keyWarning)
      else accept(text, context)
    } catch (e) {
      if (current()) {
        if (e instanceof UnsafeRecordingText) return report(keyWarning)
        const service = provider.presetId === 'hosted' ? '音声認識サーバー' : 'Deepgram'
        const status =
          e && typeof e === 'object' && 'statusCode' in e
            ? e.statusCode
            : e && typeof e === 'object' && 'status' in e
              ? e.status
              : undefined
        report(
          status === 401 || status === 403
            ? service + 'のキーと権限を確認してください。'
            : status === 429
              ? service + 'の利用制限に達しました。時間をおいてください。'
              : '文字起こしできませんでした。録音の内容、通信環境と設定を確認してください。再送時は再び料金がかかることがあります。',
        )
      }
    } finally {
      if (active.current === job) clear()
    }
  }
  const content = (
    <>
      <ion-list inset={true}>
        <ion-list-header>録音ファイルから文字起こし</ion-list-header>
        {providers.length > 0 && (
          <>
            <ion-item>
              <ion-select
                label="録音の送信先"
                okText="決定"
                cancelText="キャンセル"
                data-testid="import-audio-provider"
                placeholder="未選択"
                disabled={blocked || locked}
                value={id}
                onionChange={(e: Event) => {
                  if (!locked) select(evValue(e))
                }}
              >
                {providers.map((r, i) => (
                  <ion-select-option key={r.id} value={r.id}>
                    {i + 1}　{containsCredential(r.label, settings) ? '音声認識' : r.label}（
                    {recordingLanguage(r, settings)}）
                  </ion-select-option>
                ))}
              </ion-select>
            </ion-item>
            {control}
            <ion-item
              button={true}
              disabled={locked || !valid()}
              data-testid="import-audio-pick"
              onClick={() => {
                if (valid() && !locked) picker.current?.click()
              }}
            >
              録音を選択
            </ion-item>
          </>
        )}
      </ion-list>
      {settings.localSpeech ? (
        <Hint>端末内の認識を選んでいる間は録音ファイルを外部に送信できません。</Hint>
      ) : !providers.length ? (
        <Hint>
          「設定」→「音声認識」でDeepgramを追加し、ベースURLを {recordingBase}{' '}
          に変更してからキーを入力し、保存してください。会話用の接続先はそのまま使えます。
        </Hint>
      ) : (
        <Hint>
          本文が空の状態でモードと送信先を選んでください。M4A、WAV、MP3、WebM、Ogg、FLAC、AACなど端末で読める音声のみ。30分、64
          MiBまで。選択だけでは送信しません。
        </Hint>
      )}
      {ready && provider && (
        <>
          <WarnCard>
            <bdi class="session-title">{ready.name}</bdi>（約{Math.max(1, Math.round(ready.audio.seconds))}
            秒）を
            {provider.presetId === 'hosted'
              ? new URL(provider.endpoint.baseUrl).host + ' の ' + provider.model
              : 'Deepgram（api.deepgram.com）のNova-3'}
            で文字起こしします。認識言語は
            {recordingLanguage(provider, settings) === 'ja'
              ? '日本語'
              : recordingLanguage(provider, settings) === 'multi'
                ? '自動（多言語）'
                : recordingLanguage(provider, settings)}
            です。
            {provider.presetId === 'hosted'
              ? '音声と今回限りの識別子を送ります。周辺音と推定話者は本文と分けて表示します。'
              : '音声のみを送り、'}
            録音は保存しません。料金がかかる場合があります。送信後に中止しても送信済みの音声や料金は取り消せません。
          </WarnCard>
          {!progress && (
            <>
              <ion-list inset={true}>
                <ion-item>
                  <ion-checkbox
                    data-testid="import-audio-agree"
                    checked={consent}
                    onionChange={(e: Event) => agree(evChecked(e))}
                  >
                    録音の送信許可を得ました
                  </ion-checkbox>
                </ion-item>
              </ion-list>
              <ion-button
                data-testid="import-audio-send"
                expand="block"
                disabled={!consent || !valid()}
                onClick={() => void send()}
              >
                音声を送信して文字起こし
              </ion-button>
            </>
          )}
        </>
      )}
      {progress && <Hint>{progress}</Hint>}
      {locked && (
        <ion-button
          data-testid="import-audio-cancel"
          expand="block"
          fill="outline"
          onClick={() => {
            clear()
            report('録音の取り込みを中止しました。')
          }}
        >
          中止
        </ion-button>
      )}
      {error && <WarnCard>{error}</WarnCard>}
    </>
  )
  return { content: controller.demo ? null : content, locked, active }
}
