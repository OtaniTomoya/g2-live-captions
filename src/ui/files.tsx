import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { type Folder, participantName } from '../db'
import {
  changeFile,
  fileBody,
  importOffice,
  importText,
  type LocalFile,
  library,
  modeLibrary,
  referenceLimit,
  setReference,
  textProblem,
} from '../files'
import { pdfText } from '../pdf-import'
import { memoryKey } from '../people'
import { evValue, Hint, Page, WarnCard } from './common'
import { useEnv } from './env'
import { FolderFilter, FolderTools, MoveFiles } from './file-folders'
import { fmtDateTime } from './format'
import { LibraryQuestion } from './library-question'
import { useRecords } from './people'
import { SheetSum } from './sheet-sum'
import { useWrite } from './tasks'

export function FilesPage() {
  const { store } = useEnv()
  const { value, signal, notice } = useRecords(() => library(store.db), undefined, true)
  const last = useRef('')
  if (value) last.current = value.generation
  return (
    <Page title="資料" back={true}>
      {notice}
      <Library key={last.current} generation={last.current} data={value} signal={signal} />
    </Page>
  )
}
function Library({
  generation,
  data,
  signal,
}: {
  generation: string
  data: Awaited<ReturnType<typeof library>> | undefined
  signal: AbortSignal | undefined
}) {
  const { store, nav } = useEnv()
  const { busy, run } = useWrite('資料を保存できません。端末の空き容量を確認してください。')
  const [query, search] = useState('')
  const [limit, more] = useState(30)
  const [draft, set] = useState<{
    title: string
    body: string
    pasted: boolean
    word?: boolean
    kind?: 'xlsx'
    pdf?: boolean
    folder: Folder | null
  }>()
  const [reading, read] = useState(false)
  const [error, report] = useState('')
  const pending = useRef<AbortSignal | undefined>(undefined)
  const problem = useMemo(() => (draft ? textProblem(draft.body) : ''), [draft?.body])
  const [filter, select] = useState('all')
  const [selection, choose] = useState<LocalFile[]>()
  const current = data?.folders.find((f) => f.id === filter)
  const scope = current?.id ?? (filter === 'none' ? 'none' : 'all')
  function reset(id: string) {
    select(id)
    choose(undefined)
    more(30)
  }
  async function pick(file: File) {
    if (!signal || signal.aborted || pending.current || busy || draft) return
    pending.current = signal
    const pdf = /[.]pdf$/i.test(file.name)
    const excel = /[.]xlsx$/i.test(file.name)
    const word = /[.]docx$/i.test(file.name)
    read(true)
    report('')
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
      const incoming = pdf
        ? { title: participantName.safeParse(file.name).data ?? '', body: await pdfText(file.slice(), deadline) }
        : await (word || excel ? importOffice : importText)(file, deadline)
      deadline.throwIfAborted()
      if (signal.aborted || !store.active()) return
      const message = textProblem(incoming.body)
      if (message) report(message)
      else
        set({ ...incoming, ...(excel && { kind: 'xlsx' as const }), word, pdf, pasted: pdf, folder: current ?? null })
    } catch {
      if (!signal.aborted)
        report(
          pdf
            ? 'PDFを読み込めません。文字を含むパスワードなしのPDF（16 MiB、300ページ以内）を選んでください。本文は1 MiBまでです。時間がかかる場合は分割してください。'
            : excel
              ? 'Excel資料を読み込めません。パスワードやマクロのない16 MiB以下の.xlsxを選んでください。シートは64枚、セルは5万件、本文は1 MiBまでです。大きな表は分割してください。'
              : word
                ? 'Word資料を読み込めません。パスワードやマクロのない16 MiB以下の.docxを選んでください。本文は1 MiBまでです。'
                : '読み込めません。UTF-8のテキスト、Markdown、CSVで1 MiB以下のファイルを選んでください。',
        )
    } finally {
      pending.current = undefined
      read(false)
      if (signal.aborted) report('読み込みを中止しました。資料を選び直してください。')
    }
  }
  const { control, picker } = useTextPicker(
    'file-input',
    signal,
    !!pending.current || !!draft,
    pick,
    '.txt,.md,.markdown,.csv,.docx,.pdf,.xlsx',
  )
  if (!data || !signal) return <>{control}</>
  const { items, folders } = data
  const names = new Map(folders.map((f) => [f.id, f.name]))
  if (draft) {
    const stale =
      draft.folder && !folders.some((f) => f.id === draft.folder?.id && f.revision === draft.folder.revision)
    const valid = participantName.safeParse(draft.title).success
    return (
      <ion-list key="preview" inset={true}>
        <ion-item>
          <ion-input
            label="資料名（80文字以内）"
            labelPlacement="stacked"
            data-testid="file-name"
            value={draft.title}
            disabled={busy}
            onionInput={(e: Event) => set({ ...draft, title: evValue(e) })}
          />
        </ion-item>
        <FolderFilter
          data={data}
          importing
          disabled={busy}
          value={stale ? '' : (draft.folder?.id ?? 'none')}
          change={(id) => {
            const folder = folders.find((f) => f.id === id)
            if (folder || id === 'none') set({ ...draft, folder: folder ?? null })
          }}
        />
        {stale && <Hint>保存先が変更されました。フォルダを選び直してください。</Hint>}
        {!valid && <Hint>空白だけの名前や制御文字は使えません。資料名を入力してください。</Hint>}
        {draft.pdf && (
          <Hint>
            PDFの非表示の文字も含まれる場合があり、読み順が原本と異なることがあります。画像の文字は認識しません。保存前に本文を確認し、不要な箇所を削除してください。
          </Hint>
        )}
        {draft.kind === 'xlsx' && (
          <Hint>
            非表示のシート・行・列を除き、セル番地と保存値を取り込みます。数式は計算せず「数式」と表示します。日付や割合が数値になり、書式で隠した値が含まれることがあります。保存前に本文を確認してください。
          </Hint>
        )}
        {draft.word && (
          <Hint>
            Wordの本文を文字として保存します。画像やコメントは含みません。書式や変更履歴によってWordの表示と異なる場合があります。保存前に本文を確認してください。
          </Hint>
        )}
        {draft.pasted ? (
          <ion-item>
            <ion-textarea
              label="本文（1 MiB以内）"
              labelPlacement="stacked"
              rows={8}
              data-testid="file-body"
              disabled={busy}
              value={draft.body}
              onionInput={(e: Event) => set({ ...draft, body: evValue(e) })}
            />
          </ion-item>
        ) : (
          <Preview body={draft.body} />
        )}
        {problem && <Hint>{problem}</Hint>}
        <ion-item>
          <ion-button fill="clear" disabled={busy} data-testid="file-cancel" onClick={() => set(undefined)}>
            キャンセル
          </ion-button>
          <ion-button
            slot="end"
            disabled={busy || !!stale || !valid || !!problem}
            data-testid="file-save"
            onClick={(e: Event) =>
              void run(
                e,
                (active) => changeFile(store.db, generation, draft, () => !signal.aborted && active()),
                () => {
                  set(undefined)
                  search('')
                  reset(draft.folder?.id ?? (scope === 'all' ? 'all' : 'none'))
                },
              )
            }
          >
            保存
          </ion-button>
        </ion-item>
      </ion-list>
    )
  }
  const key = memoryKey(query)
  const found = items.filter(
    (f) => (scope === 'all' || scope === (f.folderId ?? 'none')) && memoryKey(f.title).includes(key),
  )
  const selected = new Set(selection?.map((f) => f.id))
  const visible = new Map(found.slice(0, limit).map((f) => [f.id, f]))
  const stale = selection?.some(
    (row) => visible.get(row.id)?.title !== row.title || visible.get(row.id)?.folderId !== row.folderId,
  )
  return (
    <>
      {control}
      <Hint>
        UTF-8のテキスト（.txt）、Markdown（.md、.markdown）、CSVは1件1
        MiBまで、Word（.docx）、Excel（.xlsx）、PDF（300ページ以内）は16 MiBまで取り込めます。取り出した本文は1
        MiBまでです。本文は文字のまま端末に保存します。モードで利用を許可すると、会話中に資料名と抜粋をAIに送ります。プライベートモードや会話の保存期間とは別に残り、全データ削除で消えます。
      </Hint>
      <ion-list inset={true}>
        <ion-item button={true} disabled={reading || !!selection} onClick={() => picker.current?.click()}>
          ファイルを選択
        </ion-item>
        <ion-item
          button={true}
          disabled={reading || !!selection}
          data-testid="file-paste"
          onClick={() => {
            if (!pending.current) {
              report('')
              set({ title: '', body: '', pasted: true, folder: current ?? null })
            }
          }}
        >
          テキストを貼り付けて追加
        </ion-item>
      </ion-list>
      {reading && <Hint>資料を読み込み中…</Hint>}
      {error && <WarnCard>{error}</WarnCard>}
      <ion-list inset={true}>
        <FolderFilter data={data} value={scope} disabled={reading} change={reset} />
        {selection ? (
          <>
            <ion-item>
              <ion-button fill="clear" onClick={() => choose(undefined)}>
                キャンセル
              </ion-button>
              {!stale && (
                <MoveFiles
                  rows={selection}
                  folders={folders}
                  signal={signal}
                  generation={generation}
                  done={() => choose(undefined)}
                />
              )}
            </ion-item>
            {stale && <Hint>一覧が変わりました。選択をキャンセルして選び直してください。</Hint>}
          </>
        ) : (
          !reading && (
            <FolderTools
              key={scope}
              data={data}
              current={current}
              signal={signal}
              clear={() => reset('all')}
              begin={() => choose([])}
            />
          )
        )}
        <ion-item>
          <ion-input
            label={`資料名で絞り込む（全${items.length}件）`}
            labelPlacement="stacked"
            data-testid="file-query"
            clearInput={true}
            value={query}
            onionInput={(e: Event) => {
              choose(undefined)
              search(evValue(e))
              more(30)
            }}
          />
        </ion-item>
        <ion-item
          button={true}
          data-testid="library-ask"
          disabled={reading || !!selection || !found.length}
          onClick={() =>
            nav.push(
              <LibraryQuestion
                files={found}
                label={
                  (current?.name ?? (scope === 'none' ? '未分類' : 'すべての資料')) +
                  (query ? '　資料名に「' + query + '」を含む' : '')
                }
              />,
            )
          }
        >
          資料に質問（{found.length}件）
        </ion-item>
        {found.slice(0, limit).map((f) => (
          <ion-item
            button={true}
            detail={!selection}
            key={f.id}
            data-testid="file-row"
            disabled={reading}
            onClick={() => {
              if (selection) {
                choose(selected.has(f.id) ? selection.filter((r) => r.id !== f.id) : [...selection, f])
                return
              }
              if (!pending.current) nav.push(<FilePage id={f.id} generation={generation} />)
            }}
          >
            <ion-label class="ion-text-wrap session-title">
              {selection && (selected.has(f.id) ? '選択中　' : '未選択　')}
              {f.title}
              <p>{names.get(f.folderId ?? '') ?? '未分類'}</p>
              <p>
                {fmtDateTime(f.createdAt)}　{f.bytes.toLocaleString('ja-JP')} バイト
              </p>
            </ion-label>
          </ion-item>
        ))}
        {!found.length && <ion-item>{key ? '該当する資料がありません。' : '保存した資料はありません。'}</ion-item>}
      </ion-list>
      {found.length > limit && (
        <ion-button fill="clear" onClick={() => more(limit + 30)}>
          さらに表示
        </ion-button>
      )}
    </>
  )
}
function FilePage({ id, generation }: { id: string; generation: string }) {
  const { store, nav, overlays } = useEnv()
  const { value, notice, signal } = useRecords(
    () =>
      store.db.transaction(
        'r',
        [store.db.files, store.db.fileBodies, store.db.fileFolders, store.db.deletion],
        async () => {
          const doc = await fileBody(store.db, id)
          return doc && { ...doc, folders: await store.db.fileFolders.orderBy('key').toArray() }
        },
      ),
    undefined,
    true,
  )
  const [page, move] = useState(0)
  const { busy, run } = useWrite('資料を削除できませんでした。')
  return (
    <Page title="資料の詳細" back={true}>
      {notice}
      {value === null && <Hint>この資料は削除されました。</Hint>}
      {value && signal && (
        <ion-list inset={true}>
          <ion-item>
            <ion-label class="ion-text-wrap session-title">{value.file.title}</ion-label>
          </ion-item>
          {!!value.folders.length && (
            <ion-item>
              <ion-label class="ion-text-wrap session-title">
                {value.folders.find((f) => f.id === value.file.folderId)?.name ?? '未分類'}
              </ion-label>
              <MoveFiles folders={value.folders} rows={[value.file]} signal={signal} generation={generation} />
            </ion-item>
          )}
          <ion-item
            button={true}
            data-testid="file-ask"
            onClick={() => nav.push(<LibraryQuestion files={[value.file]} label={value.file.title} />)}
          >
            この資料に質問
          </ion-item>
          <SheetSum body={value.body} title={value.file.title} excel={value.kind === 'xlsx'} signal={signal} />
          <Preview body={value.body} saved={{ page, move }} />
          <ion-item
            button={true}
            disabled={busy}
            data-testid="file-delete"
            onClick={(e: Event) => {
              const page = (e.currentTarget as HTMLElement).closest<HTMLElement>('.ion-page')
              void run(
                e,
                async (active) => {
                  if (
                    !(await overlays.confirm({
                      header: 'この資料を削除しますか',
                      message: '端末から資料を削除し、すべてのモードから外します。元のファイルは残ります。',
                      destructive: true,
                      confirm: '削除',
                      signal,
                    }))
                  )
                    return null
                  return changeFile(store.db, generation, value.file, () => !signal.aborted && active())
                },
                () => {
                  if (page) nav.pop(page)
                },
              )
            }}
          >
            <ion-label color="danger">資料を削除</ion-label>
          </ion-item>
        </ion-list>
      )}
    </Page>
  )
}
export function pagesOf(body: string) {
  const chunks = /[\s\S]{1,2000}/uy
  const parts =
    typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(body)
      : undefined
  const pages: string[] = []
  let start = 0
  while (start < body.length) {
    chunks.lastIndex = start
    const limit = start + chunks.exec(body)![0].length
    const boundary = parts?.containing(limit)?.index ?? limit
    // Split a single oversized cluster at a code point to bound page size.
    const end = boundary > start ? boundary : limit
    pages.push(body.slice(start, end))
    start = end
  }
  return pages
}
function Preview({ body, saved }: { body: string; saved?: { page: number; move: (page: number) => void } }) {
  const [index, set] = useState(0)
  const page = saved?.page ?? index
  const move = saved?.move ?? set
  const pages = useMemo(() => pagesOf(body), [body])
  return (
    <>
      {pages.length > 1 && (
        <ion-item>
          <ion-button slot="start" disabled={!page} onClick={() => move(page - 1)}>
            前へ
          </ion-button>
          {page + 1} / {pages.length}
          <ion-button
            slot="end"
            data-testid="file-next"
            disabled={page >= pages.length - 1}
            onClick={() => move(page + 1)}
          >
            次へ
          </ion-button>
        </ion-item>
      )}
      <ion-item>
        <ion-label class="ion-text-wrap session-title">
          <div class="cue-text" data-testid="file-text">
            {pages[page]}
          </div>
        </ion-label>
      </ion-item>
    </>
  )
}

export function ModeFilesPage({ modeId }: { modeId: string }) {
  const { store, nav } = useEnv()
  const { value, notice, signal } = useRecords(() => modeLibrary(store.db, modeId), undefined, true)
  const { busy, run } = useWrite('参考資料を変更できませんでした。もう一度お試しください。')
  const [lastOpened, mark] = useState<string>()
  const [query, search] = useState('')
  const [limit, more] = useState(30)
  const key = memoryKey(query)
  const [filter, select] = useState('all')
  const names = new Map(value?.folders.map((f) => [f.id, f.name]))
  const scope = filter === 'none' || names.has(filter) ? filter : 'all'
  const found =
    value?.items
      .filter((f) => (scope === 'all' || scope === (f.folderId ?? 'none')) && memoryKey(f.title).includes(key))
      .sort((a, b) => Number(value.selected.has(b.id)) - Number(value.selected.has(a.id))) ?? []
  return (
    <Page title="参考資料" back={true}>
      {notice}
      {value === null && <Hint>このモードは削除されました。</Hint>}
      {value && signal && (
        <>
          <Hint>
            選択中 {value.selected.size} / {referenceLimit}
            件。変更はすぐに保存されます。外しても資料は残ります。「AIで参考資料を使う」を許可したモードでは、会話中に資料名と関連する抜粋をAIに送ります。
          </Hint>
          {value.selected.size >= referenceLimit && <Hint>別の資料を追加するには、選択中の資料を外してください。</Hint>}
          {!value.items.length ? (
            <Hint>「会話」→「資料」でファイルやテキストを追加してください。</Hint>
          ) : (
            <ion-list inset={true}>
              <FolderFilter
                data={value}
                value={scope}
                disabled={busy}
                change={(id) => {
                  select(id)
                  more(30)
                }}
              />
              <ion-item>
                <ion-input
                  label="資料名で絞り込む"
                  labelPlacement="stacked"
                  clearInput={true}
                  data-testid="reference-query"
                  value={query}
                  onionInput={(e: Event) => {
                    search(evValue(e))
                    more(30)
                  }}
                />
              </ion-item>
              {found.slice(0, limit).map((f) => {
                const selected = value.selected.has(f.id)
                return (
                  <ion-item key={f.id}>
                    <ion-label class="ion-text-wrap session-title">
                      {lastOpened === f.id && (
                        <p>
                          <ion-text color="primary">直前に開いた資料</ion-text>
                        </p>
                      )}
                      {f.title}
                      <p>{names.get(f.folderId ?? '') ?? '未分類'}</p>
                      <p>
                        {fmtDateTime(f.createdAt)}　{f.bytes.toLocaleString('ja-JP')} バイト
                      </p>
                      <ion-button
                        fill="clear"
                        size="small"
                        data-testid="reference-view"
                        onClick={() => {
                          mark(f.id)
                          nav.push(<FilePage id={f.id} generation={value.generation} />)
                        }}
                      >
                        本文を見る
                      </ion-button>
                    </ion-label>
                    <ion-button
                      slot="end"
                      fill={selected ? 'outline' : 'solid'}
                      data-reference={f.id}
                      disabled={busy || (!selected && value.selected.size >= referenceLimit)}
                      onClick={(e: Event) =>
                        void run(e, (active) =>
                          setReference(
                            store.db,
                            value.generation,
                            modeId,
                            f.id,
                            !selected,
                            () => !signal.aborted && active(),
                          ),
                        )
                      }
                    >
                      {selected ? '外す' : '追加'}
                    </ion-button>
                  </ion-item>
                )
              })}
              {!found.length && <ion-item>該当する資料がありません。</ion-item>}
            </ion-list>
          )}
          {found.length > limit && (
            <ion-button fill="clear" onClick={() => more(limit + 30)}>
              さらに表示
            </ion-button>
          )}
        </>
      )}
    </Page>
  )
}

export function useTextPicker(
  testId: string,
  signal: AbortSignal | undefined,
  blocked: boolean,
  pick: (file: File) => Promise<void>,
  accept = '.txt,.md,.markdown,.csv',
) {
  return useFileSelection(
    testId,
    signal,
    blocked,
    async (files) => {
      if (files[0]) await pick(files[0])
    },
    accept,
    1,
  )
}
export function useFileSelection(
  testId: string,
  signal: AbortSignal | undefined,
  blocked: boolean,
  pick: (files: File[]) => Promise<void>,
  accept: string,
  max: number,
) {
  const { nav, stackTab } = useEnv()
  const picker = useRef<HTMLInputElement>(null)
  const [waiting, queue] = useState<File[]>()
  const [pickerId, invalidate] = useState(0)
  useLayoutEffect(() => {
    const cancel = () => {
      queue(undefined)
      invalidate((n) => n + 1)
    }
    const off = nav.subscribe(() => {
      if (nav.current() !== stackTab) cancel()
    })
    window.addEventListener('pagehide', cancel)
    return () => {
      off()
      window.removeEventListener('pagehide', cancel)
    }
  }, [nav])
  useLayoutEffect(() => {
    if (!waiting || !signal || signal.aborted || document.hidden || blocked) return
    queue(undefined)
    void pick(waiting)
  }, [waiting, signal])
  const control = (
    <input
      key={pickerId}
      type="file"
      hidden={true}
      ref={picker}
      data-testid={testId}
      multiple={max > 1}
      accept={accept}
      onChange={(e) => {
        const input = e.currentTarget
        const list = input.files
        const file = list?.length ? (list.length > max ? [] : Array.from(list)) : undefined
        input.value = ''
        if (file && input === picker.current && input.isConnected && nav.current() === stackTab && !blocked) queue(file)
      }}
    />
  )
  return { control, picker }
}
