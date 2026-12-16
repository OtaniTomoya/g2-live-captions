import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { changeMerge, type Folder, type FolderChange, folderKey, type SessionRow } from '../db'
import { reconcile } from '../retention'
import { evValue, Hint } from './common'
import { useData, useEnv } from './env'

import { mergeScreen } from './merged'

const messages = {
  invalid: 'フォルダ名は表示できる文字で1〜80文字にしてください。改行や制御文字、「すべて」「未分類」は使えません。',
  duplicate: '同じ名前のフォルダがあります。',
  changed: '会話またはフォルダが変更されました。一覧を確認してください。',
}
export function useFolders(
  sessions: readonly SessionRow[] | null | undefined,
  openOverview: (id: string) => void,
  onJoined: () => void,
) {
  const env = useEnv()
  const { store, overlays } = env
  const { folders } = useData()
  const [filter, setFilter] = useState('all')
  const [draft, setDraft] = useState<{ before: Folder | null; name: string; touched?: boolean } | null>(null)
  const [selection, select] = useState<SessionRow[] | null>(null)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const current = folders.find((f) => f.id === filter)
  const scope = current?.id ?? (filter === 'none' ? 'none' : 'all')
  const rows = useMemo(
    () => sessions?.filter((s) => scope === 'all' || (s.folderId ?? 'none') === scope) ?? [],
    [sessions, scope],
  )
  const selected = useRef(selection)
  useLayoutEffect(() => {
    selected.current = selection
  }, [selection])
  useLayoutEffect(() => {
    if (!sessions) {
      select(null)
      return
    }
    if (scope !== filter) setFilter(scope)
    if (scope !== filter) select((old) => old && [])
    else
      select((old) => {
        if (!old) return null
        const byId = new Map(rows.map((row) => [row.id, row]))
        const kept: SessionRow[] = []
        for (const item of old) {
          const row = byId.get(item.id)
          if (row && row.folderId === item.folderId) kept.push(row.title === item.title ? item : row)
        }
        return kept.length === old.length && kept.every((item, i) => item === old[i]) ? old : kept
      })
  }, [sessions, filter, scope])
  async function run(get: () => Promise<FolderChange | null>) {
    if (lock.current || !store.active()) return
    lock.current = true
    setBusy(true)
    try {
      const change = await get()
      if (!change || !store.active()) return
      const result = await store.changeFolder(change)
      if (!store.active()) return
      if (result !== 'saved') {
        overlays.toast(messages[result], 'danger')
        if (result === 'changed') select(null)
        return
      }
      setDraft(null)
      select(null)
      if (change.type === 'delete') setFilter('all')
      if (change.type === 'move') {
        const count = change.rows.filter((row) => row.folderId !== change.destination?.id).length
        overlays.toast(`${count}件を移動しました`)
      }
    } catch {
      if (store.active()) overlays.toast('フォルダの変更を保存できませんでした。もう一度お試しください。', 'danger')
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const mounted = useRef(true)
  useLayoutEffect(
    () => () => {
      mounted.current = false
    },
    [],
  )
  async function join(event: Event) {
    if (!selection || selection.length < 2 || lock.current) return
    const screen = mergeScreen(event, env)
    const active = () => mounted.current && screen.valid()
    lock.current = true
    setBusy(true)
    try {
      if (
        !(await overlays.confirm({
          header: selection.length + '件を結合しますか',
          message:
            '元の会話と保存期限は変わりません。あとから解除できます。' +
            selection
              .map((s) => '　' + new Date(s.startedAt).toLocaleString('ja-JP') + ' ' + (s.title ?? s.modeName))
              .join(''),
          confirm: '結合',
        })) ||
        !active()
      )
        return
      await reconcile(store.db)
      const result = selection === selected.current ? await changeMerge(store.db, selection, 'join', active) : 'changed'
      await store.refreshSessions()
      if (!active()) return
      select(null)
      if (result === 'changed')
        overlays.toast('会話が変更されたか、結合済みの一部だけを選択しています。一覧から選び直してください。', 'danger')
      else {
        setFilter('all')
        onJoined()
        overlays.toast('会話を結合しました')
      }
    } catch {
      if (active()) overlays.toast('結合できませんでした。一覧を確認してください。', 'danger')
    } finally {
      screen.close()
      lock.current = false
      setBusy(false)
    }
  }
  const move = () =>
    run(async () => {
      if (!selection?.length) return null
      const target = await overlays.choose({
        header: `${selection.length}件の移動先`,
        options: [{ text: '未分類', value: 'none' }, ...folders.map((f) => ({ text: f.name, value: f.id }))].filter(
          (option) => selection.some((row) => (row.folderId ?? 'none') !== option.value),
        ),
      })
      if (!target) return null
      if (selection !== selected.current) {
        if (store.active()) overlays.toast(messages.changed, 'danger')
        return null
      }
      const destination = folders.find((f) => f.id === target) ?? null
      if (!destination && target !== 'none') return null
      const moving = selection.some((row) => row.folderId !== destination?.id)
      return moving ? { type: 'move', rows: selection, destination } : null
    })
  const counts = new Map<string, number>()
  for (const s of sessions ?? []) {
    const key = s.folderId ?? 'none'
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const controls = (
    <ion-list inset={true}>
      <ion-item>
        <ion-select
          label="フォルダ"
          interface="popover"
          value={scope}
          selectedText={
            scope === 'all'
              ? `すべて　${sessions?.length ?? 0}件`
              : `${current?.name ?? '未分類'}　${counts.get(scope) ?? 0}件`
          }
          disabled={busy || !!draft}
          data-testid="folder-filter"
          onionChange={(e: Event) => {
            if (lock.current || draft) return
            select((old) => old && [])
            setFilter(evValue(e))
          }}
        >
          <ion-select-option value="all">すべて　{sessions?.length ?? 0}件</ion-select-option>
          <ion-select-option value="none">未分類　{counts.get('none') ?? 0}件</ion-select-option>
          {folders.map((f) => (
            <ion-select-option value={f.id} key={f.id}>
              {f.name}　{counts.get(f.id) ?? 0}件
            </ion-select-option>
          ))}
        </ion-select>
      </ion-item>
      {draft ? (
        <>
          <ion-item>
            <ion-input
              label="フォルダ名"
              labelPlacement="stacked"
              data-testid="folder-name"
              disabled={busy}
              autocomplete="off"
              value={draft.name}
              onionInput={(e: Event) => {
                if (!lock.current) setDraft({ ...draft, touched: true, name: evValue(e) })
              }}
            />
          </ion-item>
          {draft.touched && !folderKey(draft.name) && <Hint>{messages.invalid}</Hint>}
          <ion-item>
            <ion-button fill="clear" disabled={busy} onClick={() => setDraft(null)}>
              キャンセル
            </ion-button>
            <ion-button
              slot="end"
              data-testid="folder-save"
              disabled={busy || !folderKey(draft.name)}
              onClick={() => void run(async () => ({ type: 'save', ...draft }))}
            >
              保存
            </ion-button>
          </ion-item>
        </>
      ) : selection ? (
        <>
          <ion-item>
            <ion-button fill="clear" disabled={busy} onClick={() => select(null)}>
              キャンセル
            </ion-button>
            {folders.length > 0 && (
              <ion-button
                slot="end"
                disabled={busy || !selection.length}
                data-testid="folder-move"
                onClick={() => void move()}
              >
                {selection.length}件を移動
              </ion-button>
            )}
          </ion-item>
          <ion-item
            button={true}
            disabled={busy || selection.length < 2}
            data-testid="merge-join"
            onClick={(e: Event) => void join(e)}
          >
            会話を結合（{selection.length}件）
          </ion-item>
          <Hint>2件以上を選びます。結合済みの会話は全件を選んでください。</Hint>
        </>
      ) : (
        <>
          <ion-item>
            <ion-button
              fill="clear"
              disabled={busy}
              data-testid="folder-new"
              onClick={() => setDraft({ before: null, name: '' })}
            >
              フォルダを作成
            </ion-button>
            {(rows.length >= 2 || (rows.length > 0 && folders.length > 0)) && (
              <ion-button
                slot="end"
                fill="clear"
                disabled={busy}
                data-testid="folder-select"
                onClick={() => select([])}
              >
                選択
              </ion-button>
            )}
          </ion-item>
          {current && (
            <ion-item
              button={true}
              detail={true}
              disabled={busy}
              data-testid="folder-overview"
              onClick={() => openOverview(current.id)}
            >
              フォルダの概要
            </ion-item>
          )}
          {current && (
            <ion-item>
              <ion-button
                fill="clear"
                disabled={busy}
                data-testid="folder-rename"
                onClick={() => setDraft({ before: current, name: current.name })}
              >
                名前を変更
              </ion-button>
              <ion-button
                fill="clear"
                color="danger"
                slot="end"
                disabled={busy}
                data-testid="folder-delete"
                onClick={() =>
                  void run(async () =>
                    (await overlays.confirm({
                      header: 'フォルダを削除しますか',
                      message: 'フォルダの概要は削除されます。中の会話は削除されず、「未分類」に戻ります。',
                      confirm: '削除',
                      destructive: true,
                    }))
                      ? { type: 'delete', before: current }
                      : null,
                  )
                }
              >
                フォルダを削除
              </ion-button>
            </ion-item>
          )}
        </>
      )}
    </ion-list>
  )
  return {
    controls,
    rows,
    scope,
    busy,
    selection,
    clear: () => select((old) => old && []),
    retain: (shown: Set<string>) => select((old) => old && old.filter((row) => shown.has(row.id))),
    reset: () => {
      setFilter('all')
      select((old) => old && [])
    },
    checkbox: (s: SessionRow, label: ComponentChildren) =>
      selection ? (
        <ion-checkbox
          labelPlacement="end"
          justify="start"
          data-pick={s.id}
          checked={selection?.some((r) => r.id === s.id) ?? false}
          disabled={busy}
          onionChange={(e: CustomEvent<{ checked: boolean }>) => {
            if (lock.current) return
            const checked = e.detail.checked
            select((old) => old && [...old.filter((row) => row.id !== s.id), ...(checked ? [s] : [])])
          }}
        >
          {label}
        </ion-checkbox>
      ) : (
        label
      ),
  }
}
