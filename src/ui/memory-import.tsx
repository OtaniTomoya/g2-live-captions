import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { readImport } from '../memory-job'
import { type Choice, combine, type Item, plan } from '../memory-merge'
import { editCard, type MemoryCard, preview, safeItem, save } from '../memory-store'
import { epoch } from '../notes'
import { evValue, Hint, Page } from './common'
import { useData, useEnv } from './env'
import { useTextPicker } from './files'
import { useRecords } from './people'
import { useWrite } from './tasks'

const messages = new Map([
  ['header', 'CSVの先頭に「種類,名前」を含め、列名の重複や未対応の列を確認してください。'],
  ['csv', 'CSVの引用符と列の数を確認してください。'],
  ['markdown', '種類の見出しと箇条書きで入力してください。入れ子は使えません。'],
  ['kind', '種類は人物、やること、場所、出来事、アイデアから選んでください。'],
  ['task', 'やることは1行2000文字以内です。分類や期限の日付も確認してください。'],
  ['card', '名前は1行80文字以内、内容は4000文字以内で入力してください。'],
  ['fields', '内容はやること以外、分類・急ぎ・期限・完了はやることだけに指定してください。'],
  ['credential', '認証情報の可能性があります。キーなどを取り除いてください。'],
  ['flag', '急ぎ・完了は「はい」「いいえ」または空欄にしてください。'],
  ['empty', '取り込む項目がありません。'],
  ['limit', '1回500件までです。ファイルを分けてください。'],
  ['timeout', '時間がかかっています。ファイルを分けてください。'],
])
type Snapshot = Awaited<ReturnType<typeof preview>>
export function MemoryImport() {
  const { store } = useEnv()
  const { value, notice, signal } = useRecords(() => preview(store.db))
  const last = useRef('')
  if (value) last.current = value.generation
  return (
    <Page title="記憶を取り込む" back={true}>
      {notice}
      <Import key={last.current} data={value} signal={signal} />
    </Page>
  )
}
function Summary({ item }: { item: Item }) {
  return (
    <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
      <strong>
        {item.kind}　{item.title}
      </strong>
      <p>
        {item.kind === 'やること'
          ? [
              item.category,
              item.due ?? '期限なし',
              item.urgent ? '急ぎ' : '通常',
              item.done ? '完了済み' : '未完了',
            ].join(' ・ ')
          : item.body}
      </p>
    </ion-label>
  )
}
function Import({ data, signal }: { data: Snapshot | undefined; signal: AbortSignal | undefined }) {
  const { store } = useEnv()
  const { settings } = useData()
  const { run, busy } = useWrite('取り込めませんでした。記録の変更や空き容量を確認し、ファイルを選び直してください。')
  const [draft, set] = useState<{ input: Item[]; stamp: string; settings: typeof settings }>()
  const [notice, report] = useState('')
  const [job, start] = useState<AbortController>()
  const [choices, choose] = useState(new Map<number, Choice>())
  const [focus, select] = useState(-1)
  const [review, toggle] = useState(false)
  const [limit, more] = useState(20)
  useLayoutEffect(() => () => job?.abort(), [job, settings])
  function clear(message = '') {
    set(undefined)
    choose(new Map())
    select(-1)
    toggle(false)
    more(20)
    report(message)
  }
  async function pick(file: File) {
    if (!signal || signal.aborted || !data || draft || job || busy) return
    const controller = new AbortController()
    start(controller)
    clear()
    try {
      const input = await readImport(
        file,
        AbortSignal.any([controller.signal, signal, AbortSignal.timeout(20000)]),
        settings,
      )
      if (controller.signal.aborted || signal.aborted || !store.active() || settings !== store.get().settings)
        throw Error()
      set({ input, stamp: data.stamp, settings })
    } catch (error) {
      report(
        signal.aborted || controller.signal.aborted
          ? '読み込みを中止しました。'
          : (messages.get(error instanceof Error ? error.message : '') ??
              '読み込めません。UTF-8で1 MiB以下のCSVかMarkdownを選んでください。'),
      )
    } finally {
      start(undefined)
    }
  }
  const { picker, control } = useTextPicker('memory-file', signal, !!job || !!draft || busy, pick, '.csv,.md,.markdown')
  if (!signal || !data) return <>{control}</>
  if (!draft)
    return (
      <>
        {control}
        <Hint>CSVまたはMarkdownを端末内で読みます。保存前に重複を確認できます。UTF-8、1 MiB以下、500件までです。</Hint>
        <ion-list inset={true}>
          <ion-item button={true} disabled={!!job || busy} onClick={() => picker.current?.click()}>
            ファイルを選ぶ
          </ion-item>
          {job && (
            <ion-item button={true} onClick={() => job.abort()}>
              読み込み中　中止
            </ion-item>
          )}
        </ion-list>
        <div class="hint" role="status">
          {notice}
        </div>
        <Hint>
          CSVの先頭行は「種類,名前,内容,分類,急ぎ,期限,完了」です。種類と名前以外の列は省略できます。Markdownは「#
          人物」の下に「- 青葉：営業」のように書きます。
        </Hint>
        <Hint>
          種類は人物・やること・場所・出来事・アイデアです。やることには内容を付けず、必要なら分類（家庭・仕事・勉強・健康・個人）、急ぎと完了（はい・いいえ）、期限（年-月-日）を指定します。
        </Hint>
        <Hint>
          取り込んだ記録は会話を削除しても残ります。やることはホームやグラスに表示され、記憶に関する質問でAIに送られる場合があります。会話の参加者や発言には追加されません。
        </Hint>
      </>
    )
  if (draft.stamp !== data.stamp || settings !== draft.settings)
    return (
      <>
        <Hint>記録または設定が変わりました。</Hint>
        <ion-button onClick={() => clear()}>選び直す</ion-button>
      </>
    )
  const { input, stamp } = draft
  const result = plan(data.list, input, choices, focus)
  const update = (i: number, c: Choice) => choose(new Map(choices).set(i, c))
  const count = result.rows.filter((r) => r.choice === 'skip').length
  const writes = [...result.writes]
  const total = review ? writes.length : input.length
  function submit(e: Event) {
    if (!review || result.invalid || !writes.length || limit < total || !signal) return
    void run(
      e,
      async (active) => {
        await save(
          store.db,
          stamp,
          input,
          choices,
          () => active() && !signal.aborted && store.get().settings === settings,
          settings,
        )
        return 'saved'
      },
      () => clear(writes.length + '件を保存しました。記憶の各分類で確認できます。'),
    )
  }
  return (
    <>
      <Hint>
        {review
          ? '保存する内容です。変更する記録は統合後の内容を表示しています。'
          : '同じ種類・名前の候補は初めは見送ります。別の記録として追加するか、まとめる相手を選んでください。'}
      </Hint>
      {review && writes.some(([, item]) => item.kind === 'やること') && (
        <Hint>やることはグラスに表示され、記憶に関する質問でAIに送られる場合があります。</Hint>
      )}
      <Hint>
        全{input.length}件　見送り{count}件　保存先{writes.length}件
      </Hint>
      <ion-list inset={true}>
        {review
          ? writes.slice(0, limit).map(([key, item]) => (
              <ion-item key={key}>
                <span slot="start">{key.startsWith('new:') ? '追加' : '変更'}</span>
                <Summary item={item} />
              </ion-item>
            ))
          : input.slice(0, limit).map((item, i) => {
              const row = result.rows[i]!
              const choice = row.choice
              return (
                <div key={i}>
                  <ion-item
                    button={true}
                    data-testid="import-choice"
                    disabled={busy}
                    onClick={() => select(focus === i ? -1 : i)}
                  >
                    <Summary item={item} />
                    <span slot="end">
                      {row.invalid ? '再選択' : choice === 'new' ? '追加' : choice === 'skip' ? '見送り' : '統合'}
                      {row.count > 0 ? '（候補' + row.count + '件）' : ''}
                    </span>
                  </ion-item>
                  {focus === i && (
                    <>
                      <ion-button fill="clear" onClick={() => update(i, 'new')}>
                        別件で追加
                      </ion-button>
                      <ion-button fill="clear" onClick={() => update(i, 'skip')}>
                        見送る
                      </ion-button>
                      {row.prior.map((c, j) => {
                        const possible = combine(c, item)
                        return (
                          <div key={c.key}>
                            <Hint>
                              {c.locked
                                ? '会話の記録（参照のみ）'
                                : c.key.startsWith('new:')
                                  ? 'ファイル内'
                                  : '保存済み'}
                              　候補{j + 1}
                            </Hint>
                            <ion-item>
                              <Summary item={c.item} />
                            </ion-item>
                            {possible ? (
                              <ion-button
                                fill="outline"
                                data-testid="import-merge"
                                onClick={() => update(i, { merge: c.key })}
                              >
                                {typeof choice === 'object' && choice.merge === c.key ? '選択中' : 'この候補にまとめる'}
                              </ion-button>
                            ) : (
                              <Hint>
                                会話に結び付いた項目、状態や期限・分類の矛盾、文字数の上限を確認してください。この候補にはまとめられません。
                              </Hint>
                            )}
                          </div>
                        )
                      })}
                    </>
                  )}
                </div>
              )
            })}
      </ion-list>
      {limit < total && (
        <ion-button fill="clear" onClick={() => more(limit + 20)}>
          さらに表示（残り{total - limit}件）
        </ion-button>
      )}
      {result.invalid && <Hint>まとめる相手が変わりました。「再選択」の項目を確認してください。</Hint>}
      {!writes.length && !result.invalid && <Hint>保存する変更がありません。項目を押すと別件として追加できます。</Hint>}
      <ion-button
        expand="block"
        fill="outline"
        data-testid="import-review"
        disabled={busy || (!review && (result.invalid || !writes.length))}
        onClick={() => {
          toggle(!review)
          select(-1)
          more(20)
        }}
      >
        {review ? '選択に戻る' : '保存内容を確認'}
      </ion-button>
      {review && (
        <ion-button expand="block" data-testid="import-save" disabled={busy || limit < total} onClick={submit}>
          {writes.length}件を保存
        </ion-button>
      )}
      <ion-button expand="block" fill="clear" disabled={busy} onClick={() => clear()}>
        取り込みをやめる
      </ion-button>
    </>
  )
}

export function CardPage({ id }: { id: string }) {
  const { store } = useEnv()
  const { value, signal, notice } = useRecords(
    () =>
      store.db.transaction('r', [store.db.cards, store.db.deletion, store.db.noteEpoch], async () => {
        if (await store.db.deletion.get('all')) throw Error()
        return { generation: await epoch(store.db), row: (await store.db.cards.get(id)) ?? null }
      }),
    undefined,
    true,
  )
  const original = useRef<{ generation: string; row: MemoryCard } | undefined>(undefined)
  if (value && original.current?.generation !== value.generation)
    original.current = value.row ? { generation: value.generation, row: value.row } : undefined
  return (
    <Page title="取り込んだ記録" back={true}>
      {notice}
      {value?.row === null && <Hint>この記録は削除されました。</Hint>}
      {original.current && (
        <Editor key={original.current.row.version} card={original.current.row} current={value?.row} signal={signal} />
      )}
    </Page>
  )
}
function Editor({
  card,
  signal,
  current,
}: {
  card: MemoryCard
  signal: AbortSignal | undefined
  current: MemoryCard | null | undefined
}) {
  const { store, overlays, nav } = useEnv()
  const { settings } = useData()
  const [title, name] = useState(card.title)
  const [body, describe] = useState(card.body)
  const { busy, run } = useWrite('変更できません。記録の状態と空き容量を確認してください。')
  if (!signal || current === undefined || (!current && title === card.title && body === card.body)) return null
  const stale = current?.version !== card.version
  const fields = { kind: card.kind, title, body }
  let issue = ''
  try {
    safeItem(fields, settings)
  } catch (error) {
    issue = messages.get(error instanceof Error ? error.message : '') ?? '内容を確認してください。'
  }
  function apply(e: Event, remove: boolean) {
    if (!signal || stale) return
    const page = (e.currentTarget as HTMLElement).closest<HTMLElement>('.ion-page')
    void run(
      e,
      async (active) => {
        if (
          remove &&
          !(await overlays.confirm({
            header: 'この記録を削除しますか',
            message: '元に戻せません。',
            confirm: '削除',
            destructive: true,
            signal,
          }))
        )
          return null
        await editCard(
          store.db,
          card,
          remove ? null : fields,
          () => active() && !signal.aborted && store.get().settings === settings,
          settings,
        )
        return 'saved'
      },
      () => {
        if (page) nav.pop(page)
      },
    )
  }
  return (
    <>
      <Hint>{card.kind}　会話の削除後も残ります。</Hint>
      <ion-list inset={true}>
        <ion-item>
          <ion-input
            label="名前"
            labelPlacement="stacked"
            value={title}
            disabled={busy}
            onionInput={(e: Event) => name(evValue(e))}
          />
        </ion-item>
        <ion-item>
          <ion-textarea
            label="内容"
            labelPlacement="stacked"
            rows={8}
            value={body}
            disabled={busy}
            onionInput={(e: Event) => describe(evValue(e))}
          />
        </ion-item>
      </ion-list>
      {stale && <Hint>別の画面で変更されています。下書きをコピーして開き直してください。</Hint>}
      {issue && <Hint>{issue}</Hint>}
      <ion-button expand="block" disabled={busy || !!issue || stale} onClick={(e: Event) => apply(e, false)}>
        保存
      </ion-button>
      <ion-button
        expand="block"
        fill="clear"
        color="danger"
        disabled={busy || stale}
        onClick={(e: Event) => apply(e, true)}
      >
        削除
      </ion-button>
    </>
  )
}
