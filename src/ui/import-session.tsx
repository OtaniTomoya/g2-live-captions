import { useMemo, useRef, useState } from 'preact/hooks'
import { importText } from '../files'
import { unsafeTranscript } from '../glasses/text'
import { importTranscript, keyWarning, transcriptInput } from '../import-session'
import { isCaptionsOnly, type Mode } from '../modes'
import { epoch } from '../notes'
import { evValue, Hint, Page, WarnCard } from './common'
import { useData, useEnv } from './env'
import { useTextPicker } from './files'
import { useRecords } from './people'
import { useRecording } from './recording'
import { SpeechContextList } from './speech-context'
import { useWrite } from './tasks'

export function ImportPage() {
  const { store } = useEnv()
  const { settings } = useData()
  const { notice, value, signal } = useRecords(() => epoch(store.db), undefined, true)
  const last = useRef<string | undefined>(undefined)
  if (value !== undefined) last.current = value
  return (
    <Page title="会話の取り込み" back={true}>
      {settings.privateMode ? (
        <WarnCard>プライベートモード中は取り込めません。</WarnCard>
      ) : (
        <>
          {notice}
          {last.current !== undefined && <ImportForm key={last.current} generation={last.current} signal={signal} />}
        </>
      )}
    </Page>
  )
}

function ImportForm({ generation, signal }: { generation: string; signal: AbortSignal | undefined }) {
  const { store, nav, stackTab } = useEnv()
  const { modes, settings } = useData()
  const options = modes.filter((m) => !m.noSave && !isCaptionsOnly(m))
  const [mode, choose] = useState<Mode>()
  const selected = options.find((m) => m.id === mode?.id && m.name === mode.name)
  const [context, setContext] = useState<import('../stt/hosted-tags').SpeechContext[]>([])
  const [body, set] = useState('')
  const [error, report] = useState('')
  const [reading, read] = useState(false)
  const [saved, finish] = useState(false)
  const pending = useRef(false)
  const { busy, run } = useWrite('取り込みに失敗しました。空き容量を確認して、もう一度保存してください。')
  const parsed = useMemo(() => transcriptInput(body, settings), [body, settings])
  const audio = useRecording(selected, signal, !!body || busy || reading || saved, (text, items) => {
    setContext(items)
    set(text)
    report('')
  })
  const locked = audio.locked || reading || busy || !signal || signal.aborted
  const valid = () =>
    !!signal &&
    !signal.aborted &&
    store.active() &&
    !store.get().settings.privateMode &&
    nav.current() === stackTab &&
    !document.hidden
  const { picker, control } = useTextPicker(
    'import-file',
    signal,
    audio.locked || !!body || busy || reading || saved,
    async (file) => {
      if (audio.active.current || audio.locked || !signal || !valid() || pending.current || body || busy || saved)
        return
      pending.current = true
      read(true)
      report('')
      try {
        const data = await importText(file, AbortSignal.any([signal, AbortSignal.timeout(15000)]))
        if (valid()) {
          if (!data.body) report('本文が空です。')
          else if (data.body.length > 200000) report('本文は10万文字以内にしてください。')
          else if (unsafeTranscript(data.body, store.get().settings)) report(keyWarning)
          else set(data.body)
        }
      } catch {
        if (valid()) report('読み込めません。1 MiB以下のUTF-8ファイルを選び直してください。')
      } finally {
        if (signal.aborted) report('読み込みを中止しました。もう一度選んでください。')
        pending.current = false
        read(false)
      }
    },
  )
  if (saved)
    return (
      <>
        <Hint>取り込みが完了しました。会話一覧から内容を確認できます。</Hint>
        <ion-button key="return" expand="block" onClick={() => nav.pop()}>
          会話一覧に戻る
        </ion-button>
      </>
    )
  return (
    <>
      {control}
      <Hint>
        本文を貼り付けるか、UTF-8のテキスト・Markdown・CSV（1
        MiB以内）を選んでください。空行を除き、1行を1つの発言として扱います。
      </Hint>
      <ion-list inset={true}>
        <ion-item>
          <ion-select
            label="モード"
            placeholder="未選択"
            data-testid="import-mode"
            value={selected?.id ?? ''}
            disabled={locked}
            onionChange={(e: Event) => choose(options.find((m) => m.id === evValue(e)))}
          >
            {options.map((m, i) => (
              <ion-select-option key={m.id} value={m.id}>
                {i + 1}　{m.name}
              </ion-select-option>
            ))}
          </ion-select>
        </ion-item>
        <ion-item button={true} disabled={locked || !!body} onClick={() => picker.current?.click()}>
          ファイルを選択
        </ion-item>
        <ion-item>
          <ion-textarea
            label="文字起こし"
            labelPlacement="stacked"
            rows={6}
            placeholder="ここに本文を貼り付け"
            data-testid="import-body"
            disabled={locked}
            value={body}
            onionInput={(e: Event) => {
              if (!audio.active.current && !audio.locked && !pending.current && !busy) {
                if (!evValue(e)) setContext([])
                set(evValue(e))
                report('')
              }
            }}
          />
        </ion-item>
      </ion-list>
      {audio.content}
      <SpeechContextList items={context} />
      {reading && <Hint>読み込み中…</Hint>}
      {error && <WarnCard>{error}</WarnCard>}
      {body && parsed.error && <WarnCard>{parsed.error}</WarnCard>}
      {mode && !selected && <WarnCard>モードが変更されました。選び直してください。</WarnCard>}
      <Hint>
        保存可能なモードだけを表示します。本文は10万文字、5,000行、各行2,000文字まで。ファイルを選び直すには本文を空にしてください。
      </Hint>
      <Hint>
        話者は不明、日時は取り込み時刻になります。保存時にAIへ送信しません。保存後は通常の会話と同じく、履歴の検索やAIへの質問、会話中の記憶の参照、保存期間の対象になります。
      </Hint>
      <ion-button
        expand="block"
        data-testid="import-save"
        disabled={locked || !selected || !parsed.lines?.length}
        onClick={(e: Event) => {
          if (!selected || !valid() || locked || pending.current || !parsed.lines?.length) return
          void run(
            e,
            (active) =>
              importTranscript(
                store.db,
                generation,
                selected,
                body,
                () => store.get().settings,
                () => valid() && active(),
                context,
              ),
            () => {
              setContext([])
              finish(true)
              set('')
              void store.refreshSessions()
            },
          )
        }}
      >
        会話として保存{parsed.lines?.length ? '（' + parsed.lines.length + '件の発言）' : ''}
      </ion-button>
    </>
  )
}
