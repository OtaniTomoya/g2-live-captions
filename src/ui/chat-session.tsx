import { liveQuery } from 'dexie'
import { useLayoutEffect, useState } from 'preact/hooks'
import { redact } from '../config'
import { listSessions, type SessionRow, sessionDetail } from '../db'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { useRetentionHold } from './retention'
import { SessionQuestions } from './session-chat'

function Title({ row }: { row: SessionRow }) {
  const { settings } = useData()
  return (
    <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
      <h2>{redact(row.title || row.modeName, settings)}</h2>
      <p>{new Date(row.startedAt).toLocaleString('ja-JP')}</p>
    </ion-label>
  )
}

export function SessionPicker({ pick, cancel }: { pick: (s: SessionRow) => void; cancel: () => void }) {
  const { db } = useEnv().store
  const [rows, set] = useState<SessionRow[] | 'failed'>()
  const [page, move] = useState(0)
  useLayoutEffect(() => {
    const read = () =>
      db.transaction('r', db.sessions, db.segments, db.deletion, async () => {
        if (await db.deletion.get('all')) throw new Error()
        const ids = new Set(await db.segments.orderBy('sessionId').uniqueKeys())
        return (await listSessions(db)).filter((s) => ids.has(s.id))
      })
    const sub = liveQuery(() => read().catch(() => 'failed' as const)).subscribe({
      next: set,
      error: () => set('failed'),
    })
    return () => sub.unsubscribe()
  }, [db])
  const size = 10
  const start = Array.isArray(rows) ? Math.min(page, Math.max(0, Math.ceil(rows.length / size) - 1)) * size : 0
  return (
    <>
      <Hint>
        確定した発言がある会話を1件選んでください。選ぶと入力中の質問だけを残してチャットをリセットします。選択だけではAIに送りません。
      </Hint>
      <ion-button fill="clear" data-testid="attach-cancel" onClick={cancel}>
        選択を取り消す
      </ion-button>
      {!rows ? (
        <Hint>会話を読み込んでいます。</Hint>
      ) : rows === 'failed' ? (
        <Hint>読み込めませんでした。選択を取り消してもう一度お試しください。</Hint>
      ) : !rows.length ? (
        <Hint>添付できる会話がありません。</Hint>
      ) : (
        <>
          <ion-list inset={true}>
            {rows.slice(start, start + size).map((s) => (
              <ion-item key={s.id} button={true} data-chat-session={s.id} onClick={() => pick(s)}>
                <Title row={s} />
              </ion-item>
            ))}
          </ion-list>
          {start > 0 && (
            <ion-button fill="clear" onClick={() => move(start / size - 1)}>
              新しい会話
            </ion-button>
          )}
          {start + size < rows.length && (
            <ion-button fill="clear" data-testid="attach-older" onClick={() => move(start / size + 1)}>
              古い会話
            </ion-button>
          )}
        </>
      )}
    </>
  )
}

export function AttachedSession({ row, initial }: { row: SessionRow; initial: string }) {
  const { db } = useEnv().store
  useRetentionHold(row.id)
  const [detail, set] = useState<Awaited<ReturnType<typeof sessionDetail>> | 'failed'>()
  useLayoutEffect(() => {
    const read = async () => ((await db.deletion.get('all')) ? null : sessionDetail(db, row.id))
    const sub = liveQuery(() => read().catch(() => 'failed' as const)).subscribe({
      next: (d) => {
        if (
          !d ||
          d === 'failed' ||
          d.session.endedAt === null ||
          !d.segments.length ||
          (d.session.transcriptRevision ?? 0) !== (row.transcriptRevision ?? 0)
        ) {
          sub.unsubscribe()
          set(d === 'failed' ? 'failed' : null)
        } else set(d)
      },
      error: () => set('failed'),
    })
    return () => sub.unsubscribe()
  }, [db, row])
  if (detail === undefined) return <Hint>会話を確認しています。</Hint>
  if (!detail || detail === 'failed')
    return (
      <Hint>
        {detail === 'failed' ? '会話を読み込めませんでした。' : '会話が変更または削除されました。'}
        添付を外して選び直してください。
      </Hint>
    )
  return (
    <ion-list inset={true}>
      <ion-item>
        <Title row={detail.session} />
      </ion-item>
      <SessionQuestions session={detail.session} segments={detail.segments} initial={initial} />
    </ion-list>
  )
}
