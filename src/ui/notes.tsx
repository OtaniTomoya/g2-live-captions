import { useRef, useState } from 'preact/hooks'
import { heading, type Kind, type Note, noteFields, noteSnapshot, writeNote } from '../notes'
import { memoryKey } from '../people'
import { evValue, Hint, Page, WarnCard } from './common'
import { useEnv } from './env'
import { fmtDateTime } from './format'
import { useRecords } from './people'
import { useWrite } from './tasks'

const names = { self: heading, topic: '話題', note: 'ノート' }
type Draft = { kind: Kind; before: Note | undefined; title: string; body: string }
export function NotesPage() {
  const { store } = useEnv()
  const { value, signal, notice } = useRecords(() => noteSnapshot(store.db), undefined, true)
  const last = useRef('')
  if (value) last.current = value.generation
  return (
    <Page title="プロフィール・ノート" back={true}>
      {notice}
      <Entries key={last.current} generation={last.current} rows={value?.rows} signal={signal} />
    </Page>
  )
}
function Entries({
  generation,
  rows,
  signal,
}: {
  generation: string
  rows: Note[] | undefined
  signal: AbortSignal | undefined
}) {
  const { store, overlays } = useEnv()
  const [tab, select] = useState<'topic' | 'note'>('topic')
  const [query, search] = useState('')
  const [limit, more] = useState(30)
  const [draft, set] = useState<Draft>()
  const { run, busy } = useWrite('保存できません。端末の空き容量を確認してください。')
  const start = (kind: Kind, before?: Note) =>
    set({ kind, before, title: before?.title ?? (kind === 'self' ? heading : ''), body: before?.body ?? '' })
  const reset = () => {
    search('')
    more(30)
  }
  const save = (event: Event, remove = false) => {
    if (!draft || !signal || signal.aborted) return
    const { kind, before, title, body } = draft
    void run(
      event,
      async (active) => {
        if (
          remove &&
          !(await overlays.confirm({
            header: names[kind] + 'を削除しますか',
            message: 'この記録は元に戻せません。',
            confirm: '削除',
            destructive: true,
            signal,
          }))
        )
          return null
        return writeNote(
          store.db,
          kind,
          before,
          remove ? null : { title, body },
          () => !signal.aborted && active(),
          generation,
        )
      },
      () => {
        set(undefined)
        reset()
      },
    )
  }
  const self = rows?.find((n) => n.kind === 'self')
  const latest = draft?.before
    ? rows?.find((n) => n.id === draft.before?.id)
    : draft?.kind === 'self'
      ? self
      : undefined
  const stale = latest?.version !== draft?.before?.version
  const valid = noteFields.safeParse(draft).success
  const key = memoryKey(query)
  const found =
    rows?.filter(
      (n) =>
        (n.kind === tab || (tab === 'topic' && n.kind === 'self')) &&
        [n.title, n.body].some((s) => memoryKey(s).includes(key)),
    ) ?? []
  const item = (n: Note) => (
    <ion-item key={n.id} button={true} detail={true} data-testid="note-row" onClick={() => start(n.kind, n)}>
      <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
        <h2>
          {n.kind === 'topic' ? '話題：' : ''}
          {n.title}
        </h2>
        <p style={{ whiteSpace: 'pre-wrap' }}>{n.body}</p>
        <p>更新　{fmtDateTime(n.updatedAt)}</p>
      </ion-label>
    </ion-item>
  )
  return (
    <>
      {rows &&
        (draft ? (
          <ion-list inset={true}>
            <ion-list-header>
              {names[draft.kind]}を{draft.before ? '編集' : '追加'}
            </ion-list-header>
            {stale && (
              <WarnCard>別の画面で変更または削除されました。キャンセルして最新の内容を確認してください。</WarnCard>
            )}
            {draft.kind !== 'self' && (
              <ion-item>
                <ion-input
                  label={draft.kind === 'topic' ? '話題' : '題名'}
                  labelPlacement="stacked"
                  value={draft.title}
                  data-testid="note-title"
                  disabled={busy}
                  onionInput={(e: Event) => set({ ...draft, title: evValue(e) })}
                />
              </ion-item>
            )}
            <ion-item>
              <ion-textarea
                label="本文"
                labelPlacement="stacked"
                autoGrow={true}
                rows={5}
                data-testid="note-body"
                disabled={busy}
                value={draft.body}
                onionInput={(e: Event) => set({ ...draft, body: evValue(e) })}
              />
            </ion-item>
            {!valid && (
              <Hint>
                {draft.kind !== 'self' ? '話題や題名は80文字以内、' : ''}
                本文は4,000文字以内で入力してください。空白だけの入力や制御文字は使えません。
              </Hint>
            )}
            <ion-item>
              <ion-button fill="clear" disabled={busy} data-testid="note-cancel" onClick={() => set(undefined)}>
                キャンセル
              </ion-button>
              <ion-button
                slot="end"
                data-testid="note-save"
                disabled={!valid || busy || stale}
                onClick={(e: Event) => save(e)}
              >
                保存
              </ion-button>
            </ion-item>
            {draft.before && (
              <ion-item
                button={true}
                disabled={busy || stale}
                data-testid="note-delete"
                onClick={(e: Event) => save(e, true)}
              >
                <ion-label color="danger">この{names[draft.kind]}を削除</ion-label>
              </ion-item>
            )}
          </ion-list>
        ) : (
          <>
            <Hint>
              自分で入力した内容を端末に保存します。プライベートモードでも保存され、会話の削除や保存期間の影響を受けません。保存時には送信しません。会話中に「質問する」を押すと、関連する本文をクイック操作のAIに送ります。「すべてのデータを削除」で一緒に消えます。
            </Hint>
            <ion-segment
              scrollable={true}
              value={tab}
              data-testid="notes-tab"
              onionChange={(e: Event) => {
                select(evValue(e) === 'note' ? 'note' : 'topic')
                reset()
              }}
            >
              <ion-segment-button value="topic">
                プロフィール（{rows.filter((n) => n.kind !== 'note').length}）
              </ion-segment-button>
              <ion-segment-button value="note">
                ノート（{rows.filter((n) => n.kind === 'note').length}）
              </ion-segment-button>
            </ion-segment>
            <ion-list inset={true}>
              {tab === 'topic' && !self && (
                <ion-item button={true} data-testid="self-add" onClick={() => start('self')}>
                  自己紹介を追加
                </ion-item>
              )}
              <ion-item button={true} data-testid="note-add" onClick={() => start(tab)}>
                {names[tab]}を追加
              </ion-item>
              <ion-item>
                <ion-input
                  label="題名や本文で絞り込む"
                  labelPlacement="stacked"
                  clearInput={true}
                  data-testid="notes-query"
                  value={query}
                  onionInput={(e: Event) => {
                    search(evValue(e))
                    more(30)
                  }}
                />
              </ion-item>
              {found.slice(0, limit).map(item)}
              {!found.length && <ion-item>{key ? '該当する記録はありません。' : 'まだ記録がありません。'}</ion-item>}
            </ion-list>
            {limit < found.length && (
              <ion-button fill="clear" expand="block" onClick={() => more(limit + 30)}>
                さらに表示
              </ion-button>
            )}
          </>
        ))}
    </>
  )
}
