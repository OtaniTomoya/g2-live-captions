import { useMemo, useState } from 'preact/hooks'
import { acknowledgeSpeakers, participantLabel, type SegmentRow, type SessionRow } from '../db'
import { suggestions } from '../transcript/cleanup'
import { speakerWarnings, type Term } from '../transcript/review'
import { SpeechPager, size } from './cleanup'
import { Hint } from './common'
import { useEnv } from './env'
import { fmtTime } from './format'

export function automaticTitle(s: SessionRow) {
  return !s.hideAutoTitle && !s.title ? s.post?.title : undefined
}
export function postStatus(s: SessionRow) {
  const p = s.post
  const state = p?.memory?.state ?? s.previousSharing
  const memory = !state
    ? ''
    : state === 'acknowledged'
      ? '　要約の共有先から回答あり。記憶の有無は接続先で確認してください。'
      : state === 'uncertain'
        ? '　要約の共有結果は未確認です。接続先で確認してください。'
        : '　要約は自動共有されていません。'
  if (!p) return (s.postCalls ? '編集前の自動整理　AI利用 ' + s.postCalls + '回' : '') + memory
  const label =
    p.phase === 'queued'
      ? (p.message ?? '自動整理の準備中（再起動後は設定を確認できた場合のみ再開）')
      : p.phase === 'sending'
        ? 'AIで整理中'
        : p.phase === 'done'
          ? '自動整理が完了しました'
          : p.message
  return (
    (label ?? '自動整理を停止しました') +
    '　AI利用 ' +
    p.spent +
    (p.total ? ' / ' + p.total : '') +
    '回' +
    (p.phase === 'queued' || p.phase === 'sending' ? '' : memory)
  )
}

type ReviewProps = {
  hideSuggestions: boolean
  session: SessionRow
  rows: SegmentRow[]
  terms: Term[]
  locked: boolean
  dirty: boolean
  current: (row: SegmentRow) => string
  edit: (row: SegmentRow, text: string) => void
  jump: (page: number) => void
}
export function PreparedReview({
  hideSuggestions,
  session,
  rows,
  terms,
  locked,
  dirty,
  current,
  edit,
  jump,
}: ReviewProps) {
  const env = useEnv()
  const [page, move] = useState(0)
  const [pages, next] = useState<Record<string, number>>({})
  const [message, report] = useState('')
  const warnings = useMemo(() => speakerWarnings(session.participants ?? [], rows), [session.participants, rows])
  const prepared = useMemo(() => suggestions(rows), [rows])
  const review = terms.flatMap((t) => {
    const row = rows[t.turn - 1],
      evidence = rows[t.evidence - 1]
    if (!row || !evidence) return []
    const before = row.editedText ?? row.text
    if (!before.includes(t.before) || !(evidence.editedText ?? evidence.text).includes(t.after)) return []
    return [
      {
        row,
        turn: t.turn,
        before,
        after: before.replace(t.before, () => t.after),
        proof:
          '用語の候補　発言' +
          t.evidence +
          '（' +
          fmtTime(evidence.at) +
          '）「' +
          (evidence.editedText ?? evidence.text) +
          '」',
      },
    ]
  })
  const items = [...review, ...prepared.map((p) => ({ ...p, proof: 'つなぎ言葉の整理' }))]
  async function acknowledge(e: Event) {
    const target = e.currentTarget as HTMLElement
    const tab = env.nav.current()
    try {
      const ok = await acknowledgeSpeakers(
        env.store.db,
        session.id,
        session.transcriptRevision ?? 0,
        () => env.store.active() && target.isConnected && env.nav.current() === tab,
      )
      report(ok ? '話者の確認を記録しました。' : '会話が変更されました。読み直してください。')
    } catch {
      report('確認を記録できませんでした。もう一度お試しください。')
    }
  }
  return (
    <>
      {!hideSuggestions && (session.post || !!session.transcriptRevision) && (
        <ion-list inset={true}>
          <ion-list-header>整理案（保存前）</ion-list-header>
          <Hint>
            元の発言はそのままです。採用する案を下書きに反映し、内容を確認して保存してください。用語はAIの推測です。人名や日付を誤って変えないよう、引用元を確認してください。
          </Hint>
          {!items.length && <ion-item>整理の候補はありません。</ion-item>}
          {items.slice(page, page + size).map(({ turn, row, before, after, proof }, i) => (
            <ion-item key={i}>
              <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
                <p>
                  発言{turn}　{fmtTime(row.at)}　{participantLabel(session.participants, row.participantId)}
                </p>
                <p>{proof}</p>
                <p>元の発言　{before}</p>
                <p>整理案　{after}</p>
                <ion-button
                  data-prepared={turn}
                  fill="clear"
                  disabled={locked || current(row) !== before}
                  onClick={() => edit(row, after)}
                >
                  {current(row) === before ? '下書きに反映' : '下書きで変更済み'}
                </ion-button>
              </ion-label>
            </ion-item>
          ))}
          {items.length > size && <SpeechPager page={page} total={items.length} move={move} testId="prepared-next" />}
        </ion-list>
      )}
      {(session.participants ?? []).length < 3 ? (
        <Hint>
          録音時の自分・相手の区別だけでは参加者を特定できません。3人以上を登録して保存すると、話者の割り当てを確認できます。
        </Hint>
      ) : (
        !session.speakersReviewed &&
        warnings.length > 0 && (
          <ion-list inset={true}>
            <ion-list-header>話者の確認（{warnings.length}件）</ion-list-header>
            <Hint>保存時点の割り当てです。録音時の話者は目安です。自動で変更されることはありません。</Hint>
            {[...new Set(warnings.map((w) => w.reason))].map((reason) => {
              const group = warnings.filter((w) => w.reason === reason)
              const warningPage = pages[reason] ?? 0
              return (
                <details class="recap-group" key={reason}>
                  <summary>
                    {reason}（{group.length}件）
                  </summary>
                  {group.slice(warningPage, warningPage + size).map(({ turn, row }) => (
                    <ion-item key={row.id} button={true} onClick={() => jump(Math.floor((turn - 1) / size) * size)}>
                      <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
                        <p>
                          発言{turn}　{fmtTime(row.at)}　{participantLabel(session.participants, row.participantId)}　
                          {row.editedText ?? row.text}
                        </p>
                      </ion-label>
                    </ion-item>
                  ))}
                  {group.length > size && (
                    <SpeechPager
                      page={warningPage}
                      total={group.length}
                      move={(n) => next({ ...pages, [reason]: n })}
                      testId="warnings-next"
                    />
                  )}
                </details>
              )
            })}
            <ion-button fill="clear" disabled={locked || dirty} onClick={acknowledge}>
              すべて確認済みにする
            </ion-button>
          </ion-list>
        )
      )}
      {message && <Hint>{message}</Hint>}
    </>
  )
}
