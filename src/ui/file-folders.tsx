import { useState } from 'preact/hooks'
import { type Folder, folderKey } from '../db'
import { changeFileFolder, type LocalFile } from '../files'
import { evValue, Hint } from './common'
import { useEnv } from './env'
import { useWrite } from './tasks'

type Library = { folders: Folder[]; items: LocalFile[]; generation: string }
export function FolderFilter({
  data,
  value,
  change,
  disabled,
  importing = false,
}: {
  data: Library
  value: string
  change: (id: string) => void
  disabled: boolean
  importing?: boolean
}) {
  const counts = new Map<string, number>()
  for (const item of data.items) {
    const id = item.folderId ?? 'none'
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const options = [{ id: 'none', name: '未分類' }, ...data.folders].map((f) => ({
    id: f.id,
    label: f.name + '　' + (counts.get(f.id) ?? 0) + '件',
  }))
  if (!importing) options.unshift({ id: 'all', label: 'すべて　' + data.items.length + '件' })
  return (
    <ion-item>
      <ion-select
        label={importing ? '保存先' : '資料フォルダ'}
        labelPlacement="stacked"
        disabled={disabled}
        data-testid={importing ? 'file-folder-target' : 'file-folder-filter'}
        cancelText="キャンセル"
        okText="決定"
        value={value}
        selectedText={options.find((o) => o.id === value)?.label ?? '選び直してください'}
        onionChange={(e: Event) => change(evValue(e))}
      >
        {options.map((o) => (
          <ion-select-option key={o.id} value={o.id}>
            {o.label}
          </ion-select-option>
        ))}
      </ion-select>
    </ion-item>
  )
}

export function MoveFiles({
  folders,
  rows,
  generation,
  signal,
  done,
}: {
  folders: Folder[]
  rows: LocalFile[]
  generation: string
  signal: AbortSignal
  done?: () => void
}) {
  const { store, overlays } = useEnv()
  const { busy, run } = useWrite('資料を移動できませんでした。')
  const options = [{ value: 'none', text: '未分類' }, ...folders.map((f) => ({ value: f.id, text: f.name }))].filter(
    (o) => rows.some((f) => (f.folderId ?? 'none') !== o.value),
  )
  return (
    <ion-button
      data-testid="file-move"
      disabled={busy || !options.length}
      onClick={(e: Event) =>
        void run(
          e,
          async (active) => {
            const id = await overlays.choose({ header: rows.length + '件の移動先', options })
            if (!id) return null
            const destination = folders.find((f) => f.id === id) ?? null
            if (!destination && id !== 'none') return 'changed'
            return changeFileFolder(
              store.db,
              generation,
              { type: 'move', rows, destination },
              () => !signal.aborted && active(),
            )
          },
          () => {
            overlays.toast('資料を移動しました。')
            done?.()
          },
        )
      }
    >
      {done ? rows.length + '件を移動' : '移動'}
    </ion-button>
  )
}

export function FolderTools({
  data,
  current,
  signal,
  clear,
  begin,
}: {
  data: Library
  current: Folder | undefined
  signal: AbortSignal
  clear: () => void
  begin: () => void
}) {
  const { store, overlays } = useEnv()
  const { busy, run } = useWrite('資料フォルダの変更を保存できませんでした。')
  const [draft, set] = useState<{ name: string; before: Folder | null }>()
  if (draft)
    return (
      <>
        <ion-item>
          <ion-input
            data-testid="file-folder-name"
            label="資料フォルダ名（80文字以内）"
            labelPlacement="stacked"
            value={draft.name}
            disabled={busy}
            onionInput={(e: Event) => set({ ...draft, name: evValue(e) })}
          />
        </ion-item>
        {!folderKey(draft.name) && <Hint>空白だけの名前、制御文字、「すべて」「未分類」は使えません。</Hint>}
        <ion-item>
          <ion-button fill="clear" disabled={busy} onClick={() => set(undefined)}>
            キャンセル
          </ion-button>
          <ion-button
            slot="end"
            data-testid="file-folder-save"
            disabled={busy || !folderKey(draft.name)}
            onClick={(e: Event) =>
              void run(
                e,
                async (active) => {
                  const result = await changeFileFolder(
                    store.db,
                    data.generation,
                    { type: 'save', ...draft },
                    () => !signal.aborted && active(),
                  )
                  if (result === 'duplicate' || result === 'invalid') {
                    overlays.toast(
                      result === 'duplicate'
                        ? '同じ名前の資料フォルダがあります。'
                        : '資料フォルダ名を確認してください。',
                      'danger',
                    )
                    return null
                  }
                  return result
                },
                () => {
                  set(undefined)
                  overlays.toast('資料フォルダを保存しました。')
                },
              )
            }
          >
            保存
          </ion-button>
        </ion-item>
      </>
    )
  return (
    <>
      <ion-item>
        <ion-button
          fill="clear"
          disabled={busy}
          data-testid="file-folder-new"
          onClick={() => set({ name: '', before: null })}
        >
          フォルダを作成
        </ion-button>
        {!!data.folders.length && (
          <ion-button slot="end" fill="clear" disabled={busy} data-testid="file-select" onClick={begin}>
            資料を選択
          </ion-button>
        )}
      </ion-item>
      {current && (
        <ion-item>
          <ion-button
            fill="clear"
            disabled={busy}
            data-testid="file-folder-rename"
            onClick={() => set({ name: current.name, before: current })}
          >
            名前を変更
          </ion-button>
          <ion-button
            slot="end"
            color="danger"
            fill="clear"
            disabled={busy}
            data-testid="file-folder-delete"
            onClick={(e: Event) =>
              void run(
                e,
                async (active) => {
                  if (
                    !(await overlays.confirm({
                      header: '資料フォルダを削除しますか',
                      message: 'フォルダ内の資料は未分類に戻ります。本文とモードの設定は残ります。',
                      destructive: true,
                      confirm: '削除',
                      signal,
                    }))
                  )
                    return null
                  return changeFileFolder(
                    store.db,
                    data.generation,
                    { type: 'delete', before: current },
                    () => !signal.aborted && active(),
                  )
                },
                clear,
              )
            }
          >
            フォルダを削除
          </ion-button>
        </ion-item>
      )}
    </>
  )
}
