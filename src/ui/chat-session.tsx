import { liveQuery } from 'dexie'
import { useLayoutEffect, useState } from 'preact/hooks'
import { redact } from '../config'
import { listSessions, type SessionRow, sessionDetail } from '../db'
import { readPolicy, reconcile } from '../retention'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { useRecords } from './people'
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
  const [page, move] = useState(0)
  const { value: rows, notice } = useRecords(() =>
    db.transaction('r', db.sessions, db.segments, db.deletion, db.retention, async () => {
      if (await db.deletion.get('all')) throw new Error()
      await readPolicy(db)
      const ids = new Set(await db.segments.orderBy('sessionId').uniqueKeys())
      return (await listSessions(db)).filter((s) => ids.has(s.id))
    }),
  )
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
        notice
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

  const [detail, set] = useState<Awaited<ReturnType<typeof sessionDetail>> | 'failed'>()
  useLayoutEffect(() => {
    let active = true
    let sub: { unsubscribe(): void } | undefined
    const stop = () => {
      active = false
      sub?.unsubscribe()
    }
    const fail = () => {
      stop()
      set('failed')
    }
    db.retentionChanges.addEventListener('failed', fail)
    const read = async () => {
      await readPolicy(db)
      return (await db.deletion.get('all')) ? null : sessionDetail(db, row.id)
    }
    void reconcile(db).then(
      () => {
        if (!active) return
        sub = liveQuery(() => read().catch(() => 'failed' as const)).subscribe({
          next: (d) => {
            if (
              !d ||
              d === 'failed' ||
              d.session.endedAt === null ||
              !d.segments.length ||
              (d.session.transcriptRevision ?? 0) !== (row.transcriptRevision ?? 0)
            ) {
              stop()
              set(d === 'failed' ? 'failed' : null)
            } else set(d)
          },
          error: fail,
        })
      },
      () => {
        if (active) fail()
      },
    )
    return () => {
      stop()
      db.retentionChanges.removeEventListener('failed', fail)
    }
  }, [db, row])
  useRetentionHold(detail && detail !== 'failed' ? row.id : undefined)
  if (detail === undefined) return <Hint>会話を確認しています。</Hint>
  if (!detail || detail === 'failed')
    return (
      <Hint>
        {detail === 'failed'
          ? '会話を読み込めませんでした。保存期間と空き容量を確認してください。'
          : '会話が変更または削除されました。'}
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
