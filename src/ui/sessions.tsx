import { liveQuery } from 'dexie'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import {
  type CueRow,
  type MinuteRow,
  type SegmentRow,
  type SessionRow,
  sessionDetail,
  validCallCount,
  validSessionTitle,
} from '../db'
import type { Format } from '../documents'
import { archiveOrigin } from '../providers'
import type { TaskRow } from '../tasks'
import { SavedAudio } from './audio-archive'
import { CodeAnswer } from './code-answer'
import { evChecked, evValue, Page, StorageWarning, useLocalZone, WarnCard } from './common'
import { DriveExport } from './drive-export'
import { useController, useData, useEnv } from './env'
import { currentExport, exportJob, publishExport, useExportRecovery } from './export-job'
import { FilesPage } from './files'
import { FolderOverview } from './folder-overview'
import { useFolders } from './folders'
import { DraftPanel } from './followup'
import {
  cueTag,
  earlierMinute,
  endMinutesNotice,
  fmtClock,
  fmtDuration,
  fmtEstimate,
  fmtTime,
  gapText,
  hasCueText,
  markedMinutes,
  ORIGINAL_AI,
  SAVE_INCOMPLETE_NOTICE,
  SPEAKER_LABEL,
  sessionDocument,
  sessionText,
  transcriptItems,
} from './format'
import { outcome as deliveryOutcome, HindsightExport } from './hindsight-export'
import { HistoryPage } from './history'
import { ImportPage } from './import-session'
import { MinuteList, RingNotes } from './live'
import { MergedPage, mergedTitle, mergeGroups, searchKey } from './merged'
import { NotesPage } from './notes'
import { OneDriveExport, oneDriveDeletion } from './onedrive-export'
import { CueBookmark, cueLabel, PeoplePage, SpeechMarks } from './people'
import { SessionPlace } from './place'
import { automaticTitle, postStatus } from './postprocess'
import { RecapPanel } from './recap'
import { RetentionNotice, useRetentionHold } from './retention'
import { SessionChat } from './session-chat'
import { SpeechContextList } from './speech-context'
import { ExpiredScreen } from './store'
import { ActionControls } from './tasks'
import { TranscriptDraft } from './transcript-edit'
import { VaultExport } from './vault'

/** 会話 tab (SPEC §11, I-147, I-152). */

export function SessionsPage() {
  const env = useEnv()
  const { sessions, settings } = useData()
  const filters = useSessionFilters()
  const folders = useFolders(
    sessions,
    (id) =>
      env.nav.push(
        <FolderOverview id={id} open={(id, focus) => env.nav.push(<SessionDetailPage id={id} focus={focus} />)} />,
      ),
    () => {
      filters.setQuery('')
      filters.setFilter(null)
    },
  )
  const { recovery } = useExportRecovery()
  useLayoutEffect(() => {
    if (sessions?.length === 0) filters.setFilter(null)
  }, [sessions])
  useEffect(() => {
    const refresh = () => void env.store.refreshSessions()
    refresh()
    const changes = env.store.db.estimateChanges
    changes.addEventListener('change', refresh)
    return () => changes.removeEventListener('change', refresh)
  }, [])
  return (
    <Page title="会話" large={true}>
      <StorageWarning />
      {recovery}
      <ion-list inset={true}>
        <ion-item
          button={true}
          detail={true}
          data-testid="history-open"
          onClick={() => env.nav.push(<HistoryPage open={(id) => env.nav.push(<SessionDetailPage id={id} />)} />)}
        >
          <ion-label>履歴を検索</ion-label>
        </ion-item>
        <ion-item
          button={true}
          detail={true}
          data-testid="people-open"
          onClick={() =>
            env.nav.push(
              <PeoplePage
                open={(id, focus, cueId) => env.nav.push(<SessionDetailPage id={id} cueId={cueId} focus={focus} />)}
              />,
            )
          }
        >
          <ion-label class="ion-text-wrap">
            人物・やること・場所<p>出来事・アイデア・ブックマーク</p>
          </ion-label>
        </ion-item>
        <ion-item button={true} detail={true} data-testid="notes-open" onClick={() => env.nav.push(<NotesPage />)}>
          <ion-label>プロフィール・ノート</ion-label>
        </ion-item>
        <ion-item button={true} detail={true} data-testid="files-open" onClick={() => env.nav.push(<FilesPage />)}>
          <ion-label>資料</ion-label>
        </ion-item>
        <ion-item
          button={true}
          detail={true}
          data-testid="import-open"
          disabled={settings.privateMode}
          onClick={() => {
            if (!env.store.get().settings.privateMode) env.nav.push(<ImportPage />)
          }}
        >
          <ion-label class="ion-text-wrap">
            録音・文字起こしを取り込む{settings.privateMode && <p>プライベートモード中は使えません</p>}
          </ion-label>
        </ion-item>
      </ion-list>
      {sessions && folders.controls}
      {sessions === null ? (
        <WarnCard
          action={
            <ion-button
              size="small"
              fill="clear"
              data-testid="sessions-retry"
              onClick={() => void env.store.refreshSessions()}
            >
              再試行
            </ion-button>
          }
        >
          会話の一覧を読み込めませんでした。
        </WarnCard>
      ) : sessions === undefined ? (
        <div class="empty" role="status">
          会話の一覧を読み込んでいます…
        </div>
      ) : sessions.length === 0 ? (
        <div class="empty" data-testid="sessions-empty">
          保存された会話はまだありません。
          <br />
          ホームからセッションを始めると、終了後にここに残ります。
        </div>
      ) : (
        <SessionLibrary sessions={sessions} filters={filters} folders={folders} />
      )}
    </Page>
  )
}

function useSessionDates() {
  const timeZone = useLocalZone()
  return useMemo(
    () => ({
      md: new Intl.DateTimeFormat('ja-JP', { timeZone, month: 'numeric', day: 'numeric' }),
      long: new Intl.DateTimeFormat('ja-JP', {
        timeZone,
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    }),
    [timeZone],
  )
}

const sessionLength = (s: SessionRow) =>
  s.imported === 'text' ? '取り込み・長さ不明' : s.endedAt === null ? '' : '長さ ' + fmtClock(s.endedAt - s.startedAt)

function useSessionFilters() {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<string | null>(null)
  return { query, setQuery, filter, setFilter }
}

function SessionLibrary({
  sessions,
  filters,
  folders,
}: {
  folders: ReturnType<typeof useFolders>
  sessions: readonly SessionRow[]
  filters: ReturnType<typeof useSessionFilters>
}) {
  const env = useEnv()
  const { query, setQuery, filter, setFilter } = filters
  const dates = useSessionDates()
  const { modes: configured } = useData()
  const { modes, entries } = useMemo(() => {
    const names = new Map(configured.map((m) => [m.id, m.name]))
    const modes = new Map<string, string>()
    const totals = new Map<string, number>()
    for (const row of sessions) {
      if (modes.has(row.modeId)) continue
      const name = names.get(row.modeId) ?? row.modeName
      modes.set(row.modeId, name)
      totals.set(name, (totals.get(name) ?? 0) + 1)
    }
    const reserved = new Set(modes.values())
    const seen = new Map<string, number>()
    for (const id of [...modes.keys()].sort()) {
      const name = modes.get(id) ?? ''
      if (totals.get(name) === 1) continue
      let n = seen.get(name) ?? 0
      do {
        n++
      } while (reserved.has(`${name}（${n}）`))
      seen.set(name, n)
      modes.set(id, `${name}（${n}）`)
    }
    const entries = folders.rows.map((row) => {
      const date = dates.long.format(row.startedAt)
      return {
        row,
        date,
        md: dates.md.format(row.startedAt),
        key: [row.title ?? automaticTitle(row) ?? '', row.modeName, modes.get(row.modeId) ?? ''].map(searchKey),
      }
    })
    const included = new Set(folders.rows.map((row) => row.modeId))
    for (const id of modes.keys()) if (!included.has(id)) modes.delete(id)
    return { modes, entries }
  }, [sessions, folders.rows, configured, dates])
  const active = filter !== null && modes.has(filter) ? filter : null
  useLayoutEffect(() => {
    if (active !== filter) setFilter(null)
  }, [active, filter])
  const needle = searchKey(query)
  const month = /^([0-9]{1,2})月(?:([0-9]{1,2})日?)?$/.exec(needle)
  const day = /^([0-9]{1,2})日$/.exec(needle)
  const dateNeedle = month
    ? `年${Number(month[1])}月${month[2] ? `${Number(month[2])}日` : ''}`
    : day
      ? `月${Number(day[1])}日`
      : needle
  const counts = new Map<string, number>()
  const parts = /^([0-9]{1,2})\/([0-9]{1,2})$/.exec(needle)
  const md = parts ? `${Number(parts[1])}/${Number(parts[2])}` : null
  const matches = entries.filter(
    ({ key, md: shortDate, date }) =>
      !needle ||
      shortDate === md ||
      searchKey(date).includes(dateNeedle) ||
      key.some((value) => value.includes(needle)),
  )
  const groups = useMemo(() => mergeGroups(sessions), [sessions])
  const collapse = !needle && active === null && folders.scope === 'all' && !folders.selection
  const visible = new Map<string, typeof entries>()
  for (const entry of matches) {
    const { row } = entry
    counts.set(row.modeId, (counts.get(row.modeId) ?? 0) + 1)
    if (active !== null && active !== row.modeId) continue
    if (collapse && row.mergeId && groups.has(row.mergeId)) continue
    const group = visible.get(row.modeId)
    if (group) group.push(entry)
    else visible.set(row.modeId, [entry])
  }
  useLayoutEffect(() => {
    if (!folders.selection?.length) return
    const shown = new Set(
      Array.from(visible.values())
        .flat()
        .map((e) => e.row.id),
    )
    if (folders.selection.some((row) => !shown.has(row.id))) folders.retain(shown)
  })
  return (
    <>
      <ion-list inset={true}>
        <ion-item>
          <ion-input
            type="search"
            label="会話を検索"
            labelPlacement="stacked"
            placeholder="会話名・モード名・日時"
            clearInput={true}
            autocomplete="off"
            value={query}
            data-testid="session-search"
            disabled={folders.busy}
            onionInput={(e: Event) => {
              folders.clear()
              setQuery(evValue(e))
            }}
          />
        </ion-item>
      </ion-list>
      <ion-segment
        disabled={folders.busy}
        scrollable={true}
        data-testid="mode-filter"
        class="session-filters"
        aria-label="モードで絞り込み"
        value={active === null ? 'all' : `mode:${active}`}
        onionChange={(e: Event) => {
          folders.clear()
          const value = evValue(e)
          if (value === 'all') setFilter(null)
          else if (value.startsWith('mode:') && modes.has(value.slice(5))) setFilter(value.slice(5))
        }}
      >
        <ion-segment-button value="all" data-testid="all-modes">
          すべて　{matches.length}件
        </ion-segment-button>
        {Array.from(modes, ([id, label]) => (
          <ion-segment-button key={id} value={`mode:${id}`} data-filter={id}>
            {label}　{counts.get(id) ?? 0}件
          </ion-segment-button>
        ))}
      </ion-segment>
      {collapse && groups.size > 0 && (
        <ion-list inset={true}>
          <ion-list-header>
            <ion-label>結合した会話（件数は元の会話で集計）</ion-label>
          </ion-list-header>
          {Array.from(groups, ([id, rows]) => (
            <ion-item
              key={id}
              data-merge={id}
              button={true}
              detail={true}
              onClick={() =>
                env.nav.push(<MergedPage id={id} open={(id) => env.nav.push(<SessionDetailPage id={id} />)} />)
              }
            >
              <ion-label class="ion-text-wrap">
                <h2>
                  {rows.length}件　
                  {rows
                    .slice(0, 2)
                    .map((s) => mergedTitle(s, s.modeName))
                    .join('・')}
                  {rows.length > 2 ? '…' : ''}
                </h2>
                <p>{dates.long.format(rows[0]!.startedAt)}</p>
                {rows.some((s) => s.imported) && (
                  <p>取り込みを含みます。取り込み分は日時が取り込み時刻で、長さは不明です。</p>
                )}
                {rows.some((s) => s.saveIncomplete) && <p>一部を保存できませんでした</p>}
                {rows
                  .filter((s) => s.post || s.postCalls || s.previousSharing)
                  .map((s) => (
                    <p key={s.id}>
                      {s.title ?? s.modeName}　{postStatus(s)}
                    </p>
                  ))}
              </ion-label>
            </ion-item>
          ))}
        </ion-list>
      )}
      {!visible.size && !(collapse && groups.size) ? (
        <div class="empty" role="status">
          条件に合う会話はありません。
          <br />
          <ion-button
            fill="clear"
            data-testid="clear-search"
            onClick={() => {
              folders.reset()
              setQuery('')
              setFilter(null)
            }}
          >
            条件をクリア
          </ion-button>
        </div>
      ) : null}
      {Array.from(visible, ([id, rows]) => (
        <ion-list inset={true} key={id} data-group={modes.get(id)}>
          <ion-list-header>
            <ion-label>{modes.get(id)}</ion-label>
          </ion-list-header>
          {rows.map(({ row: s, date }) => (
            <div class="session-row" key={s.id}>
              <ion-item
                button={!folders.selection}
                detail={!folders.selection}
                data-session={s.id}
                onClick={() => {
                  if (!folders.selection) env.nav.push(<SessionDetailPage id={s.id} />)
                }}
              >
                {folders.checkbox(
                  s,
                  <ion-label style={folders.selection ? { whiteSpace: 'normal', overflowWrap: 'anywhere' } : undefined}>
                    {s.title || automaticTitle(s) ? (
                      <h2 class="ion-text-wrap session-title">{s.title ?? 'AI案　' + automaticTitle(s)}</h2>
                    ) : null}
                    {(s.post || !!s.postCalls || s.previousSharing) && (
                      <p class="ion-text-wrap">
                        {s.post && <span aria-hidden="true" data-post-phase={s.post.phase} />}
                        {postStatus(s)}
                      </p>
                    )}
                    {s.mergeId && groups.has(s.mergeId) && <p>結合済み</p>}
                    {date}
                    {s.hindsight ? (
                      <p>Hindsight　{deliveryOutcome[s.hindsight.state]}</p>
                    ) : s.hindsightSkipped ? (
                      <p>Hindsightへの自動送信を見送りました。</p>
                    ) : null}
                    {s.saveIncomplete ? <p>一部を保存できませんでした</p> : null}
                    <p>
                      {sessionLength(s)}　AI費用 {fmtEstimate(s)}
                    </p>
                  </ion-label>,
                )}
              </ion-item>
              {!folders.selection && (
                <ion-button
                  fill="clear"
                  data-export-session={s.id}
                  aria-label={`${s.title || automaticTitle(s) || s.modeName} ${date} ${sessionLength(s)}を書き出す`}
                  onClick={() => env.nav.push(<SessionDetailPage id={s.id} exportOnly />)}
                >
                  <ion-icon slot="icon-only" name="share-outline" />
                </ion-button>
              )}
            </div>
          ))}
        </ion-list>
      ))}
    </>
  )
}

function SessionTitle({ session, read }: { session: SessionRow; read: Read }) {
  const env = useEnv()
  const [edit, setEdit] = useState<{ before: string | undefined; draft: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  if (!edit)
    return (
      <ion-item
        button={true}
        data-testid="rename"
        onClick={() => setEdit({ before: session.title, draft: session.title ?? automaticTitle(session) ?? '' })}
      >
        <ion-label class="ion-text-wrap session-title">
          <p>会話名</p>
          {session.title ?? (automaticTitle(session) ? 'AI案　' + automaticTitle(session) : '名前を付ける')}
        </ion-label>
      </ion-item>
    )
  const valid = validSessionTitle(edit.draft.trim())
  const changed = !saving && edit.before !== session.title
  const save = async () => {
    if (!read.latest || pending.current || !valid || changed) return
    pending.current = true
    setSaving(true)
    try {
      const saved = await env.store.renameSession(session.id, edit.before, edit.draft)
      if (!env.store.active()) return
      if (saved) {
        if (read.latest) setEdit(null)
      } else env.overlays.toast('会話が変更されました。開き直してください。', 'danger')
    } catch (error) {
      if (env.store.active())
        env.overlays.toast(
          error instanceof ExpiredScreen
            ? ExpiredScreen.text
            : '会話名を保存できませんでした。もう一度お試しください。',
          'danger',
        )
    } finally {
      pending.current = false
      setSaving(false)
    }
  }
  return (
    <>
      <ion-item>
        <ion-input
          data-testid="title-input"
          label="会話名"
          labelPlacement="stacked"
          value={edit.draft}
          disabled={saving}
          autocomplete="off"
          placeholder="空欄で元の表示に戻します"
          onionInput={(e: Event) => setEdit({ ...edit, draft: evValue(e) })}
        />
      </ion-item>
      {changed ? (
        <WarnCard>会話名が変更されました。キャンセルしてから編集し直してください。</WarnCard>
      ) : !valid ? (
        <WarnCard>会話名は改行や制御文字を含めず80文字以内で入力してください。</WarnCard>
      ) : null}
      <ion-item lines="none">
        <ion-button fill="clear" disabled={saving} onClick={() => setEdit(null)}>
          キャンセル
        </ion-button>
        <ion-button slot="end" data-testid="save-title" disabled={saving || changed || !valid} onClick={save}>
          保存
        </ion-button>
      </ion-item>
    </>
  )
}

type Detail = {
  recap?: import('../recap').Recap
  session: SessionRow
  segments: SegmentRow[]
  cues: CueRow[]
  minutes: MinuteRow[]
  tasks: TaskRow[]
}
type Read = { latest: Detail | null; document: Detail | null }
function sameDocument(a: Detail, b: Detail) {
  // Classification is local metadata and has no effect on document contents.
  const documentSession = (s: SessionRow) => JSON.stringify({ ...s, marks: undefined })
  return (
    a.recap?.generation === b.recap?.generation &&
    documentSession(a.session) === documentSession(b.session) &&
    a.segments.length === b.segments.length &&
    a.segments.every((v, i) => JSON.stringify(v) === JSON.stringify(b.segments[i])) &&
    a.cues.length === b.cues.length &&
    a.cues.every((v, i) => JSON.stringify(v) === JSON.stringify(b.cues[i])) &&
    a.minutes.length === b.minutes.length &&
    a.minutes.every((m, i) => {
      const n = b.minutes[i]
      return n && n.id === m.id && n.text === m.text && n.kind === m.kind && n.answer === m.answer && n.at === m.at
    })
  )
}
type DetailView = 'loading' | 'failed' | 'missing' | { detail: Detail; read: Read; document: Detail }

function useSessionDetail(id: string) {
  useRetentionHold(id)
  const { db } = useEnv().store
  const [view, setView] = useState<DetailView>('loading')
  const [attempt, setAttempt] = useState(0)
  useLayoutEffect(() => {
    setView('loading')
    // A fresh subscription on retry must never revalidate an old dialog choice.
    const read: Read = { latest: null, document: null }
    const receive = (detail: Detail | null | 'failed') => {
      if (sub.closed) return
      if (detail === null || detail === 'failed') {
        read.document = read.latest = null
        sub.unsubscribe()
        setView(detail === null ? 'missing' : 'failed')
        return
      }
      if (!read.document || !sameDocument(read.document, detail)) read.document = { ...detail, tasks: [] }
      read.latest = detail
      setView({ detail, read, document: read.document })
    }
    // Dexie filters AbortError and DatabaseClosedError before the observer's error callback.
    const sub = liveQuery(() => sessionDetail(db, id).catch(() => 'failed' as const)).subscribe({
      next: receive,
      error: () => receive('failed'),
    })
    return () => {
      read.document = read.latest = null
      sub.unsubscribe()
    }
  }, [db, id, attempt])
  return { view, retry: () => setAttempt(attempt + 1) }
}

/** Export failure toasts (SPEC §11). */
export const EXPORT_ERROR = {
  noClipboard: 'この端末ではコピーできません',
  copy: 'コピーできませんでした',
  share: '共有できませんでした',
} as const

// Clipboard and Web Share outlive a popped detail page.
function DocumentExport({
  detail,
  read,
  include,
  consume,
  canNotify,
  disabled,
}: {
  detail: Detail
  read: Read
  include: boolean
  consume: () => void
  canNotify: (token: symbol) => boolean
  disabled: boolean
}) {
  const env = useEnv()
  const [ready, setReady] = useState<{
    file: File
    url: string
    share: boolean
    included: boolean
    source: Detail
  } | null>(null)
  const task = useRef<symbol | null>(null)
  const [interrupted, setInterrupted] = useState(false)
  const mounted = useRef(true)
  useLayoutEffect(() => {
    const clear = () => {
      if (exportJob?.phase === 'prepare' && exportJob.token === task.current) {
        if (canNotify(exportJob.token) && read.document && read.document !== detail)
          env.overlays.toast('会話が更新されました。ファイルを作成し直してください。', 'danger')
        publishExport(null)
      }
      setReady(null)
    }
    const background = () => {
      if (exportJob?.phase === 'prepare' && exportJob.token === task.current) {
        clear()
        setInterrupted(true)
      }
    }
    const visibility = () => {
      if (document.hidden) background()
    }
    window.addEventListener('pagehide', background)
    document.addEventListener('visibilitychange', visibility)
    const off = env.nav.subscribe(() => {
      if (env.nav.current() !== env.stackTab) clear()
    })
    return () => {
      window.removeEventListener('pagehide', background)
      document.removeEventListener('visibilitychange', visibility)
      off()
      clear()
    }
  }, [env, detail])
  useLayoutEffect(
    () => () => {
      mounted.current = false
    },
    [],
  )
  useLayoutEffect(
    () => () => {
      if (ready) {
        URL.revokeObjectURL(ready.url)
        if (
          read.document &&
          read.document !== ready.source &&
          mounted.current &&
          env.store.active() &&
          env.nav.current() === env.stackTab &&
          exportJob?.phase !== 'share'
        )
          env.overlays.toast('会話が更新されたため、作成済みのファイルを破棄しました。')
      }
    },
    [ready],
  )
  const current = () =>
    mounted.current && env.store.active() && env.nav.current() === env.stackTab && read.document === detail
  function prepare(format: Format) {
    if (exportJob || !current()) return
    consume()
    setInterrupted(false)
    setReady(null)
    const token = Symbol()
    task.current = token
    const fail = () => {
      if (exportJob?.token !== token) return
      publishExport(null)
      if (current())
        env.overlays.toast('ファイルを作成できませんでした。テキストでの書き出しもお試しください。', 'danger')
    }
    let worker: Worker | undefined
    publishExport({ token, phase: 'prepare', stop: () => worker?.terminate() })
    try {
      worker = new Worker(new URL('../document-worker.ts', import.meta.url), { type: 'module' })
      worker.onerror = fail
      worker.onmessageerror = fail
      worker.onmessage = ({ data }) => {
        if (exportJob?.token !== token) return
        if (!(data instanceof Blob) || !data.size || !current()) return fail()
        try {
          const file = new File([data], 'conversation.' + format, { type: data.type })
          let share = false
          try {
            share = typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] }) === true
          } catch {}
          setReady({ file, url: URL.createObjectURL(file), share, included: include, source: detail })
          publishExport(null)
        } catch {
          fail()
        }
      }
      worker.postMessage({
        format,
        report: sessionDocument(detail.session, detail.segments, detail.cues, detail.minutes, include, detail.recap),
      })
    } catch {
      fail()
    }
  }
  async function shareFile() {
    if (!ready || exportJob || !current() || ready.source !== detail) return
    const token = Symbol()
    publishExport({ token, phase: 'share' })
    try {
      await navigator.share({ files: [ready.file] })
    } catch (e) {
      if (canNotify(token) && !(e instanceof Error && e.name === 'AbortError'))
        env.overlays.toast(EXPORT_ERROR.share, 'danger')
    } finally {
      if (currentExport()?.token === token) publishExport(null)
    }
  }
  return (
    <>
      <ion-item>
        <ion-button fill="clear" disabled={disabled} data-testid="make-pdf" onClick={() => prepare('pdf')}>
          PDFを作成
        </ion-button>
        <ion-button fill="clear" disabled={disabled} data-testid="make-docx" onClick={() => prepare('docx')}>
          Wordを作成
        </ion-button>
      </ion-item>
      {interrupted && (
        <div role="status" class="hint">
          画面を離れたため、ファイルの作成を中止しました。もう一度作成してください。
        </div>
      )}
      {ready?.source === detail && (
        <>
          <div class="hint" role="status">
            {ready.file.name.endsWith('.pdf') ? 'PDF' : 'Word'}（
            {ready.included ? 'キューと引用あり' : 'キューと引用なし'}
            ）を作成しました。タブを移動するとファイルは破棄されます。端末で保存できない場合はテキストで書き出してください。
          </div>
          <ion-item>
            <ion-button
              fill="clear"
              disabled={disabled}
              href={ready.url}
              target="_blank"
              rel="noopener noreferrer"
              download={ready.file.name}
              onClick={(e: Event) => {
                if (exportJob || !current()) {
                  e.preventDefault()
                  return
                }
                // Probe the controller's exclusive idle check, including final writes and background minutes.
                const release = env.controller.holdStarts?.('handoff')
                if (!release) {
                  e.preventDefault()
                  env.overlays.toast(
                    env.controller.getState().micCloseError || env.translate?.getTranslateState().closeError
                      ? 'マイクを閉じ直してから保存してください。'
                      : '会話・翻訳・議事録の作成・動作チェック・接続テスト・履歴への質問などが終わってから保存してください。',
                  )
                  return
                }
                release()
              }}
            >
              保存
            </ion-button>
            {ready.share && (
              <ion-button disabled={disabled} fill="clear" data-testid="share-file" onClick={shareFile}>
                ファイルを共有
              </ion-button>
            )}
            <ion-button disabled={disabled} fill="clear" onClick={() => setReady(null)}>
              破棄
            </ion-button>
          </ion-item>
        </>
      )}
    </>
  )
}

export function SessionDetailPage({
  id,
  focus,
  cueId,
  exportOnly = false,
}: {
  exportOnly?: boolean
  id: string
  focus?: number | undefined
  cueId?: number | undefined
}) {
  const env = useEnv()
  const { readingId } = useController()
  const reading = readingId === id
  const dates = useSessionDates()
  // A confirmed deletion belongs to this page, even if its live read is retried.
  const page = useMemo(() => ({ id, mounted: true }), [id])
  useLayoutEffect(() => {
    return () => {
      page.mounted = false
    }
  }, [page])
  const { view, retry } = useSessionDetail(id)
  const [cueRead, setCueRead] = useState<Read | null>(null)
  const { recovery, exporting } = useExportRecovery()
  const available = typeof view !== 'string' && view.detail.cues.some(hasCueText) ? view.read : null
  useLayoutEffect(() => {
    if (!available) setCueRead(null)
  }, [available])
  const [tab, setTab] = useState<'transcript' | 'cues' | 'minutes'>('transcript')

  if (typeof view === 'string' || view.detail.session.id !== id)
    return (
      <Page title="会話" back={true}>
        {recovery}
        {view === 'failed' ? (
          <WarnCard
            action={
              <ion-button size="small" fill="clear" data-testid="detail-retry" onClick={retry}>
                再試行
              </ion-button>
            }
          >
            会話を読み込めませんでした。
          </WarnCard>
        ) : (
          <div class="empty" role="status">
            {view === 'missing' ? 'この会話は見つかりません。' : '会話を読み込んでいます…'}
          </div>
        )}
      </Page>
    )
  const { read, detail } = view
  const { session: s, segments, cues, minutes } = detail
  const support = s.state.ai?.showSupport !== false || cues.length > 0
  const byMinute = new Map(detail.tasks.map((t) => [t.minuteId, t]))
  const minutesVisible = s.state.ai?.showMinutes !== false || minutes.length > 0

  const canNotify = (token: symbol) =>
    exportJob?.token === token && page.mounted && env.store.active() && env.nav.current() === env.stackTab
  const exportText = async () => {
    if (!read.latest || exportJob) return
    const token = Symbol()
    publishExport({ token, phase: 'choose' })
    setCueRead(null)
    try {
      await deliverText(token, cueRead === read && available === read)
    } catch {
      if (canNotify(token)) env.overlays.toast(EXPORT_ERROR.share, 'danger')
    } finally {
      if (currentExport()?.token === token) publishExport(null)
    }
  }
  const deliverText = async (token: symbol, includeCues: boolean) => {
    const canShare = typeof navigator.share === 'function'
    const choice = canShare
      ? await env.overlays.choose({
          header: 'テキストで書き出す',
          options: [
            { text: 'コピー', value: 'copy' },
            { text: '共有…', value: 'share' },
          ],
        })
      : 'copy'
    // The final minutes (§18.2) may have arrived while the share menu was open.
    if (exportJob?.token !== token || (choice !== 'copy' && choice !== 'share')) return
    publishExport({ token, phase: choice })
    const latest = read.latest
    if (!latest) {
      if (page.mounted) env.overlays.toast('会話の状態が変わったため、書き出しを中止しました。', 'danger')
      return
    }
    const text = () =>
      sessionText(latest.session, latest.segments, latest.cues, latest.minutes, includeCues, latest.recap)
    if (choice === 'copy') {
      // The Even app WebView may lack the Clipboard API (SPEC §11, Q14): say so instead of a raw error.
      if (typeof navigator.clipboard?.writeText !== 'function') {
        env.overlays.toast(EXPORT_ERROR.noClipboard, 'danger')
        return
      }
      try {
        await navigator.clipboard.writeText(text())
        if (canNotify(token)) env.overlays.toast('コピーしました', 'success')
      } catch {
        if (canNotify(token)) env.overlays.toast(EXPORT_ERROR.copy, 'danger')
      }
    } else if (choice === 'share') {
      try {
        await navigator.share({ title: latest.session.modeName, text: text() })
      } catch (e) {
        // The user closed the share sheet: not a failure.
        if (e instanceof Error && e.name === 'AbortError') return
        if (canNotify(token)) env.overlays.toast(EXPORT_ERROR.share, 'danger')
      }
    }
  }

  const del = async () => {
    if (!read.latest) return
    const ok = await env.overlays.confirm({
      header: 'この会話を削除しますか',
      message:
        '音声・場所・文字起こし・キュー・議事録・保存した要約と、この会話から追加したやることが削除されます。所属フォルダの概要も消えます。元に戻せません。' +
        'Obsidian用に保管したノートは残ります。' +
        oneDriveDeletion(s, env.store.get().settings) +
        (s.driveDocument ? 'Google ドライブの文書は残ります。' : '') +
        (s.hindsight ? 'Hindsightに送信済みの内容は残ります。' : '') +
        (archiveOrigin() ? 'クラウドに保管した録音は「保存した音声」で別途削除してください。' : ''),
      confirm: '削除',
      destructive: true,
    })
    if (!ok) return
    if (!read.latest) {
      if (page.mounted) env.overlays.toast('会話の状態が変わったため、削除を中止しました。', 'danger')
      return
    }
    try {
      await env.store.deleteSession(page.id)
      if (page.mounted) env.nav.popToRoot(env.stackTab)
      env.overlays.toast('削除しました')
    } catch {
      env.overlays.toast('会話を削除できませんでした。', 'danger')
    }
  }

  const exportControls = (
    <>
      {segments.some((row) => row.participantId) && (
        <ion-item>
          <ion-label class="ion-text-wrap" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
            割り当てた参加者名はテキスト・PDF・Wordの書き出しに含まれます。
          </ion-label>
        </ion-item>
      )}
      {s.transcriptRevision && (minutes.some((m) => earlierMinute(s, m)) || cues.length) ? (
        <ion-item>
          <ion-label class="ion-text-wrap" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
            {ORIGINAL_AI}
          </ion-label>
        </ion-item>
      ) : null}
      {recovery}
      {available && (
        <ion-item>
          <ion-toggle
            data-testid="export-cues"
            disabled={exporting}
            checked={cueRead === read}
            onionChange={(e: Event) => {
              if (!exportJob) setCueRead(evChecked(e) ? read : null)
            }}
          >
            <span style={{ whiteSpace: 'normal' }}>キューと引用を書き出しに含める</span>
          </ion-toggle>
        </ion-item>
      )}
      <DriveExport session={s} />
      <OneDriveExport session={s} />
      <VaultExport session={s} />
      <HindsightExport session={s} />
      <DocumentExport
        detail={view.document}
        read={read}
        include={cueRead === read && available === read}
        consume={() => setCueRead(null)}
        canNotify={canNotify}
        disabled={exporting}
      />
    </>
  )
  if (exportOnly)
    return (
      <Page title="会話を書き出す" back={true}>
        <ion-list inset={true}>
          <ion-item>
            <ion-label class="ion-text-wrap session-title export-identity">
              <h2>{s.title ?? (automaticTitle(s) ? 'AI案　' + automaticTitle(s) : s.modeName)}</h2>
              <p>
                {s.modeName}　{dates.long.format(s.startedAt)}　{sessionLength(s)}
              </p>
            </ion-label>
          </ion-item>
          <RetentionNotice id={id} />

          {s.saveIncomplete && <WarnCard>{SAVE_INCOMPLETE_NOTICE}</WarnCard>}
          {s.endMinutesLimited && <WarnCard>{endMinutesNotice(s)}</WarnCard>}
          {exportControls}
          <ion-item button={true} disabled={exporting} onClick={exportText} data-testid="export">
            テキストで書き出す
          </ion-item>
        </ion-list>
      </Page>
    )
  const selectedCue = cueId === undefined ? undefined : cues.find((c) => c.id === cueId)
  const items = transcriptItems(segments, s.gaps, s.participants)
  return (
    <Page
      title={s.modeName}
      back={true}
      end={
        <ion-button disabled={exporting} onClick={exportText} aria-label="テキストで書き出す" data-testid="export">
          <ion-icon slot="icon-only" name="share-outline" />
        </ion-button>
      }
    >
      <ion-list inset={true}>
        <SessionTitle session={s} read={read} />
        {s.imported === 'text' && (
          <ion-item>
            <ion-label class="ion-text-wrap">文字起こしから取り込みました。発言の日時は取り込み時刻です。</ion-label>
          </ion-item>
        )}
        {selectedCue && (
          <ion-item data-testid="kept-cue">
            <ion-label class="ion-text-wrap cue-item session-title">
              <p>{cueLabel(s, selectedCue)}</p>
              <div class="cue-text">{selectedCue.text}</div>
              {selectedCue.code && <CodeAnswer code={selectedCue.code} />}
              <CueBookmark session={s} cue={selectedCue} />
            </ion-label>
          </ion-item>
        )}
        {s.endedAt !== null && segments.length > 0 && (
          <SpeechMarks key={s.id} session={s} rows={segments} focus={focus} />
        )}
        {s.endedAt !== null && env.controller.openReader && (
          <ion-item
            button
            data-testid="read-glasses"
            onClick={() => {
              if (reading) env.controller.closeReader?.()
              else if (!read.latest || !env.controller.openReader?.(id))
                env.overlays.toast('グラスの接続を確認し、会話や翻訳などを終了してからお試しください。', 'danger')
            }}
          >
            <ion-label>{reading ? 'グラスの閲覧を終了' : 'グラスで読む'}</ion-label>
          </ion-item>
        )}
        {s.endedAt !== null && <SavedAudio key={id} id={id} />}
        <SpeechContextList items={s.speechContext} />
        <RingNotes notes={s.ringNotes} persisted />
        {s.endedAt !== null && <SessionPlace key={id} id={id} />}
        <RetentionNotice id={id} />
        {(s.post || !!s.postCalls || s.previousSharing) && (
          <ion-item>
            <ion-label class="ion-text-wrap">
              {postStatus(s)}
              {s.post && (
                <p>
                  整理案は「参加者と文字起こしを編集」で確認できます。手動で要約を作成すると新たに利用回数を使います。
                  {(s.post.phase === 'queued' || s.post.phase === 'sending') && '進行中の自動整理は停止します。'}
                </p>
              )}
            </ion-label>
          </ion-item>
        )}
        <ion-item
          button={true}
          data-testid="edit-transcript"
          onClick={() => env.nav.push(<TranscriptEditor id={id} />)}
        >
          参加者と文字起こしを編集
        </ion-item>
        {exportControls}
        <ion-item>
          <ion-label>{s.imported ? '取り込み日時' : '開始'}</ion-label>
          <ion-note slot="end">{dates.long.format(s.startedAt)}</ion-note>
        </ion-item>
        <ion-item>
          <ion-label>長さ</ion-label>
          <ion-note slot="end">
            {s.imported === 'text' ? '不明' : s.endedAt !== null ? fmtDuration(s.endedAt - s.startedAt) : '—'}
          </ion-note>
        </ion-item>
        <ion-item>
          <ion-label>AI費用（概算）</ion-label>
          <ion-note slot="end" data-testid="session-cost">
            {fmtEstimate(
              s,
              true,
              validCallCount(s.llmCalls)
                ? s.estimate?.end
                  ? `会話中${s.llmCalls}回・終了後1回`
                  : `${s.llmCalls}回`
                : '回数不明',
            )}
          </ion-note>
        </ion-item>
      </ion-list>

      {s.saveIncomplete ? <WarnCard>{SAVE_INCOMPLETE_NOTICE}</WarnCard> : null}
      {s.endMinutesLimited ? <WarnCard>{endMinutesNotice(s)}</WarnCard> : null}
      {s.endedAt !== null && segments.length > 0 && (
        <DraftPanel
          key={JSON.stringify([s.id, s.transcriptRevision ?? 0])}
          saved={{ sessionId: s.id, revision: s.transcriptRevision ?? 0 }}
          segments={segments}
        />
      )}
      {s.endedAt !== null && segments.length > 0 && (
        <SessionChat key={JSON.stringify(['chat', s.id, s.transcriptRevision ?? 0])} session={s} segments={segments} />
      )}
      <RecapPanel {...detail} />
      {support || minutesVisible ? (
        <div style={{ padding: '0 16px' }}>
          <ion-segment
            value={tab}
            data-testid="detail-tabs"
            onionChange={(e: Event) => {
              const v = evValue(e)
              if (v === 'transcript' || v === 'cues' || v === 'minutes') setTab(v)
            }}
          >
            <ion-segment-button value="transcript">
              <ion-label>文字起こし</ion-label>
            </ion-segment-button>
            {support ? (
              <ion-segment-button value="cues">
                <ion-label>キュー（{cues.length}）</ion-label>
              </ion-segment-button>
            ) : null}
            {minutesVisible ? (
              <ion-segment-button value="minutes">
                <ion-label>議事録（{minutes.length}）</ion-label>
              </ion-segment-button>
            ) : null}
          </ion-segment>
        </div>
      ) : null}
      {tab === 'transcript' ? (
        items.length === 0 ? (
          <div class="empty">文字起こしはありません。</div>
        ) : (
          <div data-testid="detail-transcript" style={{ paddingTop: '8px' }}>
            {items.map((t) =>
              t.kind === 'gap' ? (
                <div class="transcript-gap" data-testid="transcript-gap" key={`gap-${t.from}`}>
                  {gapText(t)}
                </div>
              ) : (
                <div class={`turn ${t.speaker}`} key={`${t.at}-${t.speaker}`}>
                  <div class="turn-head">
                    {t.label ?? SPEAKER_LABEL[t.speaker]}
                    {!t.timedParagraphs && '　' + fmtTime(t.at)}
                  </div>
                  {t.paragraphs.map((p, index) => (
                    <p key={`${index}-${p}`}>{p}</p>
                  ))}
                </div>
              ),
            )}
          </div>
        )
      ) : tab === 'minutes' ? (
        <MinuteList
          items={markedMinutes(s, minutes)}
          empty="議事録はありません"
          actions={(i) => <ActionControls minute={minutes[i]} task={byMinute.get(minutes[i]?.id)} />}
        />
      ) : cues.length === 0 ? (
        <div class="empty">キューはありません。</div>
      ) : (
        <ion-list inset={true} data-testid="detail-cues">
          {cues.map((c) => (
            <ion-item key={c.id ?? c.at} lines="full">
              <ion-label class="ion-text-wrap cue-item session-title">
                <div>
                  <span class="cue-label">{cueTag(c)}</span>
                  <span class="cue-quiet">
                    {fmtTime(c.at)}
                    {c.quiet ? '　控えめ' : ''}
                  </span>
                </div>
                <div class="cue-text">{c.text}</div>
                {c.code && <CodeAnswer code={c.code} />}
                <CueBookmark session={s} cue={c} />
                {c.trigger ? <div class="cue-trigger">「{c.trigger}」</div> : null}
              </ion-label>
            </ion-item>
          ))}
        </ion-list>
      )}
      <ion-list inset={true}>
        <ion-item button={true} detail={false} onClick={del} data-testid="delete-session">
          <ion-label color="danger">この会話を削除</ion-label>
        </ion-item>
      </ion-list>
    </Page>
  )
}

export function TranscriptEditor({ id }: { id: string }) {
  const { view, retry } = useSessionDetail(id)
  const retained = useRef<Detail | null>(null)
  const [generation, reset] = useState(0)
  if (view === 'missing') retained.current = null
  else if (typeof view !== 'string') retained.current = view.detail
  const detail = retained.current
  if (detail && detail.session.id === id)
    return (
      <TranscriptDraft
        key={generation}
        session={detail.session}
        segments={detail.segments}
        terms={detail.recap?.terms ?? []}
        unavailable={typeof view === 'string' ? view : null}
        retry={retry}
        reload={() => reset(generation + 1)}
      />
    )
  if (typeof view === 'string')
    return (
      <Page title="参加者と発言" back={true}>
        <ion-list inset={true}>
          <ion-item>
            {view === 'loading'
              ? '会話を読み込んでいます…'
              : view === 'missing'
                ? 'この会話は見つかりません。'
                : '会話を読み込めませんでした。'}
          </ion-item>
          {view === 'failed' && (
            <ion-button fill="clear" onClick={retry}>
              再試行
            </ion-button>
          )}
        </ion-list>
      </Page>
    )
  return null
}
