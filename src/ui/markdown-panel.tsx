import { useLayoutEffect, useState } from 'preact/hooks'
import type { Settings } from '../config'
import { epoch } from '../notes'
import { importMarkdown, MarkdownProblem, previewMarkdown, type VaultNote, vaultExcerpt } from '../vault'
import { Hint } from './common'
import { useEnv } from './env'
import { useFileSelection } from './files'
import { useRecords } from './people'
import { useExport } from './use-export'

export function MarkdownPanel({ settings, close }: { settings: Settings; close: () => void }) {
  const { store } = useEnv()
  const { notice, signal, value } = useRecords(
    async () => ({ deleting: await store.db.deletion.count(), generation: await epoch(store.db) }),
    undefined,
    true,
  )
  const [selection, set] = useState<{ files: File[]; generation: string }>()
  const { picker, control } = useFileSelection(
    'vault-markdown',
    signal,
    !!selection || !!value?.deleting,
    async (files) => {
      if (value) set({ files, generation: value.generation })
    },
    '.md,.markdown',
    100,
  )
  if (selection)
    return (
      <Review
        files={selection.files}
        generation={selection.generation}
        settings={settings}
        close={close}
        reset={() => set(undefined)}
      />
    )
  return (
    <>
      {control}
      {notice}
      <Hint>
        UTF-8のMarkdownを100件まで選べます。1件32,000バイトまでです。本文だけを文字として取り込みます。ファイル名は保存しません。
      </Hint>
      <ion-button disabled={!signal || !!value?.deleting} onClick={() => picker.current?.click()}>
        Markdownを選ぶ
      </ion-button>
      <ion-button fill="clear" onClick={close}>
        取り込みを閉じる
      </ion-button>
    </>
  )
}
function Review({
  files,
  settings,
  close,
  reset,
  generation,
}: {
  files: File[]
  generation: string
  settings: Settings
  close: () => void
  reset: () => void
}) {
  const { store, overlays } = useEnv()
  const { signal, active, anchor, lock } = useExport(settings, close, () => {})
  const [busy, wait] = useState(false)
  const [rows, show] = useState<VaultNote[]>()
  const [message, say] = useState('')
  const owner = { settings, active }
  async function pick(files: File[]) {
    if (busy || rows || !active()) return
    wait(true)
    say('読み込み中です。')
    try {
      const data = await previewMarkdown(files, owner, AbortSignal.any([signal, AbortSignal.timeout(20000)]))
      if (active()) {
        show(data)
        say('')
      }
    } catch (e) {
      if (active()) say(e instanceof MarkdownProblem ? e.message : '読み込めませんでした。もう一度お試しください。')
    } finally {
      if (active()) wait(false)
    }
  }
  useLayoutEffect(() => {
    void pick(files)
  }, [files])
  async function save(batch: VaultNote[]) {
    if (busy || !active()) return
    wait(true)
    try {
      if (
        !(await overlays.confirm({
          signal,
          header: '保管庫に取り込みますか',
          message:
            batch.length +
            '件を確認し、本文が重複しないノートだけを端末に保存します。元のファイルを消しても残ります。保管庫で削除できます。',
          confirm: '取り込む',
        })) ||
        !active()
      )
        return
      const result = await importMarkdown(store.db, batch, owner, generation)
      if (!active()) return
      if (result === 'full') {
        say('保管庫は100件までです。既存のノートを削除するか、数を減らしてください。')
        return
      }
      overlays.toast(result + '件保存しました。重複は' + (batch.length - result) + '件です。', 'success')
      lock()
    } catch {
      if (active()) say('保存できませんでした。端末の空き容量を確認してください。')
    } finally {
      if (active()) wait(false)
    }
  }
  return (
    <div ref={anchor}>
      {message && <Hint>{message}</Hint>}
      {rows ? (
        <>
          <Hint>{rows.length}件の冒頭を表示しています。保存するのは全文です。</Hint>
          <ion-list inset={true}>
            {rows.map((row, i) => (
              <ion-item key={row.id}>
                <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
                  {i + 1}　{new TextEncoder().encode(row.speech).length}バイト
                  <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{vaultExcerpt(row.speech, 80)}</p>
                </ion-label>
              </ion-item>
            ))}
          </ion-list>
          <ion-button disabled={busy} onClick={() => void save(rows)}>
            取り込みを確認
          </ion-button>
        </>
      ) : null}
      <ion-button disabled={busy} fill="clear" onClick={reset}>
        選び直す
      </ion-button>
      <ion-button fill="clear" onClick={lock}>
        取り込みを閉じる
      </ion-button>
    </div>
  )
}
