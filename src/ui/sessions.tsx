import { liveQuery } from 'dexie'
import { useEffect, useLayoutEffect, useMemo, useState } from 'preact/hooks'
import { type CueRow, type MinuteRow, type SegmentRow, type SessionRow, sessionDetail, validCallCount } from '../db'
import { evValue, Page, WarnCard } from './common'
import { useData, useEnv } from './env'
import {
  cueTag,
  endMinutesNotice,
  fmtCost,
  fmtDateTime,
  fmtDuration,
  fmtTime,
  gapText,
  SAVE_INCOMPLETE_NOTICE,
  SPEAKER_LABEL,
  sessionText,
  transcriptItems,
} from './format'
import { MinuteList } from './live'

/** 会話 tab (SPEC §11, I-147, I-152). */

/** Sessions grouped by mode name; groups ordered by their newest session. */
export function groupSessions(rows: readonly SessionRow[]): { mode: string; rows: SessionRow[] }[] {
  const out: { mode: string; rows: SessionRow[] }[] = []
  for (const r of rows) {
    const g = out.find((x) => x.mode === r.modeName)
    if (g) g.rows.push(r)
    else out.push({ mode: r.modeName, rows: [r] })
  }
  return out
}

export function SessionsPage() {
  const env = useEnv()
  const { sessions } = useData()
  useEffect(() => {
    void env.store.refreshSessions()
  }, [])
  return (
    <Page title="会話" large={true}>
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
        groupSessions(sessions).map((g) => (
          <ion-list inset={true} key={g.mode} data-group={g.mode}>
            <ion-list-header>
              <ion-label>{g.mode}</ion-label>
            </ion-list-header>
            {g.rows.map((s) => (
              <ion-item
                key={s.id}
                button={true}
                detail={true}
                data-session={s.id}
                onClick={() => env.nav.push(<SessionDetailPage id={s.id} />)}
              >
                <ion-label>
                  {fmtDateTime(s.startedAt)}
                  {s.saveIncomplete ? <p>一部を保存できませんでした</p> : null}
                  <p>
                    {s.endedAt !== null ? fmtDuration(s.endedAt - s.startedAt) : ''}　AI費用 {fmtCost(s.costUsd)}
                  </p>
                </ion-label>
              </ion-item>
            ))}
          </ion-list>
        ))
      )}
    </Page>
  )
}

type Detail = { session: SessionRow; segments: SegmentRow[]; cues: CueRow[]; minutes: MinuteRow[] }
type Read = { latest: Detail | null }
type DetailView = 'loading' | 'failed' | 'missing' | { detail: Detail; read: Read }

function useSessionDetail(id: string) {
  const { db } = useEnv().store
  const [view, setView] = useState<DetailView>('loading')
  const [attempt, setAttempt] = useState(0)
  useLayoutEffect(() => {
    setView('loading')
    // A fresh subscription on retry must never revalidate an old dialog choice.
    const read: Read = { latest: null }
    const receive = (detail: Detail | null | 'failed') => {
      if (sub.closed) return
      if (detail === null || detail === 'failed') {
        read.latest = null
        sub.unsubscribe()
        setView(detail === null ? 'missing' : 'failed')
        return
      }
      read.latest = detail
      setView({ detail, read })
    }
    // Dexie filters AbortError and DatabaseClosedError before the observer's error callback.
    const sub = liveQuery(() => sessionDetail(db, id).catch(() => 'failed' as const)).subscribe({
      next: receive,
      error: () => receive('failed'),
    })
    return () => {
      read.latest = null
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

export function SessionDetailPage({ id }: { id: string }) {
  const env = useEnv()
  // A confirmed deletion belongs to this page, even if its live read is retried.
  const page = useMemo(() => ({ id, mounted: true }), [id])
  useLayoutEffect(() => {
    return () => {
      page.mounted = false
    }
  }, [page])
  const { view, retry } = useSessionDetail(id)
  const [tab, setTab] = useState<'transcript' | 'cues' | 'minutes'>('transcript')

  if (typeof view === 'string' || view.detail.session.id !== id)
    return (
      <Page title="会話" back={true}>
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
  const minutesVisible = s.state.ai?.showMinutes !== false || minutes.length > 0

  const exportText = async () => {
    if (!read.latest) return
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
    if (choice !== 'copy' && choice !== 'share') return
    const latest = read.latest
    if (!latest) {
      if (page.mounted) env.overlays.toast('会話の状態が変わったため、書き出しを中止しました。', 'danger')
      return
    }
    const text = () => sessionText(latest.session, latest.segments, latest.cues, latest.minutes)
    if (choice === 'copy') {
      // The Even app WebView may lack the Clipboard API (SPEC §11, Q14): say so instead of a raw error.
      if (typeof navigator.clipboard?.writeText !== 'function') {
        env.overlays.toast(EXPORT_ERROR.noClipboard, 'danger')
        return
      }
      try {
        await navigator.clipboard.writeText(text())
        env.overlays.toast('コピーしました', 'success')
      } catch {
        env.overlays.toast(EXPORT_ERROR.copy, 'danger')
      }
    } else if (choice === 'share') {
      try {
        await navigator.share({ title: latest.session.modeName, text: text() })
      } catch (e) {
        // The user closed the share sheet: not a failure.
        if (e instanceof Error && e.name === 'AbortError') return
        env.overlays.toast(EXPORT_ERROR.share, 'danger')
      }
    }
  }

  const del = async () => {
    if (!read.latest) return
    const ok = await env.overlays.confirm({
      header: 'この会話を削除しますか',
      message: '文字起こし・キュー・議事録が削除されます。元に戻せません。',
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
      if (page.mounted) env.nav.popToRoot('sessions')
      env.overlays.toast('削除しました')
    } catch {
      env.overlays.toast('会話を削除できませんでした。', 'danger')
    }
  }

  const items = transcriptItems(segments, s.gaps)
  return (
    <Page
      title={s.modeName}
      back={true}
      end={
        <ion-button onClick={exportText} aria-label="テキストで書き出す" data-testid="export">
          <ion-icon slot="icon-only" name="share-outline" />
        </ion-button>
      }
    >
      <ion-list inset={true}>
        <ion-item>
          <ion-label>開始</ion-label>
          <ion-note slot="end">{fmtDateTime(s.startedAt)}</ion-note>
        </ion-item>
        <ion-item>
          <ion-label>長さ</ion-label>
          <ion-note slot="end">{s.endedAt !== null ? fmtDuration(s.endedAt - s.startedAt) : '—'}</ion-note>
        </ion-item>
        <ion-item>
          <ion-label>AI費用</ion-label>
          <ion-note slot="end" data-testid="session-cost">
            {fmtCost(s.costUsd)}（{validCallCount(s.llmCalls) ? `${s.llmCalls}回` : '回数不明'}）
          </ion-note>
        </ion-item>
      </ion-list>
      {s.saveIncomplete ? <WarnCard>{SAVE_INCOMPLETE_NOTICE}</WarnCard> : null}
      {s.endMinutesLimited ? <WarnCard>{endMinutesNotice(s)}</WarnCard> : null}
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
                    {SPEAKER_LABEL[t.speaker]}　{fmtTime(t.at)}
                  </div>
                  {t.paragraphs.map((p) => (
                    <p key={p}>{p}</p>
                  ))}
                </div>
              ),
            )}
          </div>
        )
      ) : tab === 'minutes' ? (
        <MinuteList items={minutes} empty="議事録はありません" />
      ) : cues.length === 0 ? (
        <div class="empty">キューはありません。</div>
      ) : (
        <ion-list inset={true} data-testid="detail-cues">
          {cues.map((c) => (
            <ion-item key={c.id ?? c.at} lines="full">
              <ion-label class="ion-text-wrap cue-item">
                <div>
                  <span class="cue-label">{cueTag(c)}</span>
                  <span class="cue-quiet">
                    {fmtTime(c.at)}
                    {c.quiet ? '　控えめ' : ''}
                  </span>
                </div>
                <div class="cue-text">{c.text}</div>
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
