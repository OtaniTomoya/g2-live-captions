import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type AppDB, changeMerge, participantLabel, type SessionRow } from '../db'
import { reconcile } from '../retention'
import { evValue, Hint, Page } from './common'
import { useEnv } from './env'
import { currentExport, publishExport, useExportRecovery } from './export-job'
import { EXPORT_NOTICE, fmtClock, fmtEstimate, gapText, SAVE_INCOMPLETE_NOTICE, SPEAKER_LABEL } from './format'
import { inTransition } from './nav'
import { automaticTitle } from './postprocess'
import { useRetentionHold } from './retention'

export function mergeScreen(event: Event, env: ReturnType<typeof useEnv>) {
  return pageGuard(event.currentTarget as HTMLElement, env)
}
export function pageGuard(anchor: HTMLElement, env: ReturnType<typeof useEnv>) {
  const page = anchor.closest<HTMLElement>('.ion-page')
  const controller = new AbortController()
  const generation = env.taskScreen.generation
  let left = false
  const leave = () => {
    left = true
    controller.abort()
  }
  const off = env.nav.subscribe(() => {
    if (env.nav.current() !== env.stackTab) leave()
  })
  page?.addEventListener('ionViewWillLeave', leave)
  window.addEventListener('pagehide', leave)
  return {
    page,
    signal: controller.signal,
    valid: () =>
      !left &&
      !!page?.isConnected &&
      env.store.active() &&
      !document.hidden &&
      !env.taskScreen.hidden &&
      generation === env.taskScreen.generation &&
      env.nav.current() === env.stackTab &&
      !inTransition(page) &&
      !page.closest('[hidden],.ion-page-hidden,.ion-page-invisible,.tab-hidden'),
    close: () => {
      off()
      page?.removeEventListener('ionViewWillLeave', leave)
      window.removeEventListener('pagehide', leave)
    },
  }
}
function SourceHold({ id }: { id: string }) {
  useRetentionHold(id)
  return null
}

export const searchKey = (text: string) => text.normalize('NFKC').trim().toLowerCase()
export function mergedTitle(s: SessionRow, fallback: string) {
  const suggestion = automaticTitle(s)
  return s.title ?? (suggestion ? 'AI案　' + suggestion : fallback)
}
export function mergeGroups(rows: readonly SessionRow[]) {
  const groups = new Map<string, SessionRow[]>()
  for (const row of rows)
    if (row.mergeId) {
      const group = groups.get(row.mergeId)
      if (group) group.push(row)
      else groups.set(row.mergeId, [row])
    }
  for (const [id, list] of groups) if (list.length < 2) groups.delete(id)
  return groups
}
async function snapshot(db: AppDB, id: string) {
  return db.transaction('r', db.sessions, db.deletion, db.segments, async () => {
    if (await db.deletion.get('all')) return null
    const rows = await db.sessions.filter((s) => s.mergeId === id && s.endedAt !== null).sortBy('startedAt')
    if (rows.length < 2) return null
    const clock = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'medium' })
    const headers = rows.map((s, i) => {
      const duration = s.imported ? '取り込み時刻・長さ不明' : fmtClock(s.endedAt! - s.startedAt)
      return [
        i + 1 + '　' + s.modeName,
        clock.format(s.startedAt) + '　' + duration + '　AI費用 ' + fmtEstimate(s),
        ...(s.saveIncomplete ? [SAVE_INCOMPLETE_NOTICE] : []),
      ].join('\n')
    })
    const entries = await Promise.all(
      rows.map(async (s, i) => {
        const speech = await db.segments.where('sessionId').equals(s.id).toArray()
        return [
          ...s.gaps.map((g) => ({ at: g.from, text: gapText(g) })),
          ...speech.map((r) => ({
            at: r.at,
            text:
              (participantLabel(s.participants, r.participantId) ??
                (r.speaker === 'unknown' ? '話者不明（同一人物とは限りません）' : SPEAKER_LABEL[r.speaker])) +
              '　' +
              (r.editedText ?? r.text),
          })),
        ].map((r) => ({ ...r, source: i + 1 }))
      }),
    )
    const lines = entries
      .flat()
      .sort((a, b) => a.at - b.at)
      .map((r) => r.source + '　' + clock.format(r.at) + '　' + r.text)
    return { rows, headers, lines }
  })
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>
export function MergedPage({ id, open }: { id: string; open: (id: string) => void }) {
  const env = useEnv()
  const { store, overlays, nav, stackTab } = env
  const [data, setData] = useState<Snapshot | 'error'>()
  const [held, setHeld] = useState<string[]>([])
  const [retry, setRetry] = useState(0)
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(100)
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)
  const version = useRef(0)
  const failRead = useRef<() => void>(() => {})
  const { exporting, recovery } = useExportRecovery()
  const active = () => alive.current && store.active() && nav.current() === stackTab && !document.hidden
  useLayoutEffect(() => {
    alive.current = true
    let stop: (() => void) | undefined
    const refresh = () => {
      const v = ++version.current
      stop?.()
      setData(undefined)
      if (!active()) return
      const error = () => {
        if (v !== version.current) return
        version.current++
        stop?.()
        setData('error')
      }
      failRead.current = error
      void reconcile(store.db)
        .then(() => {
          if (v !== version.current || !active()) return
          const sub = liveQuery(() => snapshot(store.db, id).catch(() => 'failed' as const)).subscribe({
            next: (value) => {
              if (v !== version.current) return
              if (value === 'failed') return error()
              setHeld(value?.rows.map((row) => row.id) ?? [])
              setData(value)
              void store.refreshSessions()
            },
            error,
          })
          stop = () => sub.unsubscribe()
        })
        .catch(error)
    }
    refresh()
    const off = nav.subscribe(refresh)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('pageshow', refresh)
    return () => {
      alive.current = false
      version.current++
      stop?.()
      off()
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('pageshow', refresh)
    }
  }, [id, retry])
  const needle = searchKey(query)
  const view = data && data !== 'error' ? data : null
  const lines = view?.lines.filter((line) => !needle || searchKey(line).includes(needle)) ?? []
  async function split(event: Event) {
    if (!view || busy || currentExport()) return
    const screen = mergeScreen(event, env)
    const v = version.current
    const valid = () => screen.valid() && active() && version.current === v
    setBusy(true)
    try {
      if (
        !(await overlays.confirm({
          header: '結合を解除しますか',
          message: '元の会話はすべて残ります。',
          confirm: '解除',
        })) ||
        !valid()
      )
        return
      await reconcile(store.db)
      const result = await changeMerge(store.db, view.rows, 'split', valid)
      await store.refreshSessions()
      if (valid()) {
        if (result === 'saved') nav.pop(screen.page)
        else overlays.toast('会話が変更されました。内容を確認してください。', 'danger')
      }
    } catch {
      if (valid()) overlays.toast('解除できませんでした。もう一度お試しください。', 'danger')
    } finally {
      screen.close()
      setBusy(false)
    }
  }
  async function deliver(event: Event, choice: 'copy' | 'share') {
    if (!view || busy || currentExport()) return
    const token = Symbol()
    const screen = mergeScreen(event, env)
    const v = version.current
    const valid = () => screen.valid() && active() && version.current === v && currentExport()?.token === token
    publishExport({ token, phase: 'prepare', stop: screen.close })
    try {
      await reconcile(store.db)
      const latest = await snapshot(store.db, id)
      if (!valid()) return
      if (!latest || JSON.stringify(latest) !== JSON.stringify(view)) {
        overlays.toast('会話が変更されたため、書き出しを中止しました。', 'danger')
        return
      }
      const text = ['結合した会話', EXPORT_NOTICE, ...latest.headers, '■ 文字起こし', ...latest.lines].join('\n')
      publishExport({ token, phase: choice })
      if (choice === 'share') await navigator.share({ title: '結合した会話', text })
      else if (!navigator.clipboard?.writeText) overlays.toast('この端末ではコピーできません', 'danger')
      else {
        await navigator.clipboard.writeText(text)
        if (valid()) overlays.toast('コピーしました', 'success')
      }
    } catch (e) {
      if (valid() && currentExport()?.phase === 'prepare') return failRead.current()
      if (valid() && !(currentExport()?.phase === 'share' && e instanceof Error && e.name === 'AbortError'))
        overlays.toast(choice === 'share' ? '共有できませんでした' : 'コピーできませんでした', 'danger')
    } finally {
      screen.close()
      if (currentExport()?.token === token) publishExport(null)
    }
  }
  return (
    <Page title="結合した会話" back>
      {held.map((id) => (
        <SourceHold id={id} key={id} />
      ))}
      {recovery}
      {!view ? (
        <div role="status" class="empty">
          {data === 'error' ? (
            <>
              会話を読み込めませんでした。<ion-button onClick={() => setRetry((n) => n + 1)}>再試行</ion-button>
            </>
          ) : data === null ? (
            '結合した会話はありません。'
          ) : (
            '読み込み中…'
          )}
        </div>
      ) : (
        <>
          <Hint>番号を選ぶと元の会話を開きます。話者番号と保存期限は元の会話ごとに異なります。</Hint>
          <ion-list inset={true}>
            {view.rows.map((s, i) => (
              <ion-item key={s.id} button={true} detail={true} disabled={busy || exporting} onClick={() => open(s.id)}>
                <ion-label class="ion-text-wrap" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  {mergedTitle(s, '無題')}
                  <br />
                  {view.headers[i]}
                </ion-label>
              </ion-item>
            ))}
          </ion-list>
          <Hint>
            検索条件にかかわらず、全件の日時・モード・費用・割り当てた参加者名と文字起こしを書き出します。会話名・ヒント・場所は含みません。
          </Hint>
          <ion-list inset={true}>
            <ion-item
              button={true}
              data-testid="merge-copy"
              disabled={busy || exporting}
              onClick={(e: Event) => void deliver(e, 'copy')}
            >
              全文をコピー
            </ion-item>
            {typeof navigator.share === 'function' && (
              <ion-item button={true} disabled={busy || exporting} onClick={(e: Event) => void deliver(e, 'share')}>
                全文を共有…
              </ion-item>
            )}
            <ion-item
              button={true}
              data-testid="merge-split"
              disabled={busy || exporting}
              onClick={(e: Event) => void split(e)}
            >
              結合を解除
            </ion-item>
          </ion-list>
          <ion-list inset={true}>
            <ion-item>
              <ion-input
                type="search"
                label="文字起こしを検索"
                labelPlacement="stacked"
                data-testid="merge-search"
                autocomplete="off"
                value={query}
                onionInput={(e: Event) => {
                  setQuery(evValue(e))
                  setLimit(100)
                }}
              />
            </ion-item>
            <Hint>{lines.length}件</Hint>
            {lines.slice(0, limit).map((line, i) => (
              <ion-item key={i}>
                <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
                  {line}
                </ion-label>
              </ion-item>
            ))}
            {lines.length > limit && (
              <ion-item button={true} onClick={() => setLimit(limit + 100)}>
                続きを表示
              </ion-item>
            )}
          </ion-list>
        </>
      )}
    </Page>
  )
}
