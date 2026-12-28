import { liveQuery } from 'dexie'
import { useLayoutEffect, useState } from 'preact/hooks'
import { chatPage, lifetimeMs, purgeChats, type SavedChat } from '../chat-history'
import { containsCredential } from '../config'
import { localDay } from '../db'
import { purgeVoices } from '../voice-profiles'
import { AnswerMarkdown } from './answer-markdown'
import { CodeAnswer } from './code-answer'
import { Hint, Page } from './common'
import { useData, useEnv } from './env'
import { fmtTime } from './format'

export function useChatExpiry() {
  useExpiry(false)
  useExpiry(true)
}

function useExpiry(voice: boolean) {
  const { store, overlays } = useEnv()
  useLayoutEffect(() => {
    const db = store.db
    let timer: number | undefined
    let off: (() => void) | undefined
    const stop = () => {
      off?.()
      off = undefined
      window.clearTimeout(timer)
    }
    const start = () => {
      stop()
      if (document.hidden || !store.active()) return
      let active = true
      const failed = () => {
        if (!active || !store.active()) return
        stop()
        overlays.toast(
          voice
            ? '無記名の声を自動削除できません。端末の保存状態を確認してください。'
            : 'チャット履歴の自動削除を確認できません。端末の保存状態を確認してください。',
          'danger',
        )
        timer = window.setTimeout(start, 60000)
      }
      const sub = liveQuery(async () => {
        if (voice) return (await db.voices.orderBy('expiresAt').first())?.expiresAt
        const chat = await db.chats.orderBy('at').first()
        return chat && chat.at + lifetimeMs
      }).subscribe({
        next: (first) => {
          if (!active) return
          window.clearTimeout(timer)
          if (first === undefined) return
          if (voice) {
            void purgeVoices(db).then(() => {
              if (active) {
                window.clearTimeout(timer)
                timer = window.setTimeout(start, Math.max(0, Math.min(first - Date.now(), 60000)))
              }
            }, failed)
            return
          }
          const remaining = first - Date.now()
          if (remaining <= 0)
            void purgeChats(db, Date.now()).then(() => {
              if (active) start()
            }, failed)
          else timer = window.setTimeout(start, Math.min(remaining, 60000))
        },
        error: failed,
      })
      off = () => {
        active = false
        sub.unsubscribe()
      }
    }
    start()
    window.addEventListener('pagehide', stop)
    window.addEventListener('pageshow', start)
    document.addEventListener('visibilitychange', start)
    return () => {
      stop()
      window.removeEventListener('pagehide', stop)
      window.removeEventListener('pageshow', start)
      document.removeEventListener('visibilitychange', start)
    }
  }, [store, overlays, voice])
}

export function ChatHistory() {
  const { store, overlays } = useEnv()
  const { settings } = useData()
  useLayoutEffect(() => {
    void purgeChats(store.db, Date.now()).catch(() => {
      if (store.active()) overlays.toast('期限切れの履歴を削除できませんでした。', 'danger')
    })
  }, [store, overlays])
  const [page, go] = useState(0)
  const [rows, set] = useState<SavedChat[] | null>()
  const [revision, refresh] = useState(0)
  useLayoutEffect(() => {
    let timer: number | undefined
    let active = true
    const reset = () => {
      set(undefined)
      refresh((x) => x + 1)
    }
    const hide = () => {
      set(undefined)
      window.clearTimeout(timer)
    }
    const visibility = () => (document.hidden ? hide() : reset())
    const sub = liveQuery(() => chatPage(store.db, Date.now(), page)).subscribe({
      next: (list) => {
        if (!active || document.hidden) return
        window.clearTimeout(timer)
        if (!list.length && page > 0) {
          go(page - 1)
          return
        }
        set(list)
        if (list.length)
          timer = window.setTimeout(
            () => refresh((x) => x + 1),
            Math.min(60000, Math.max(0, list[list.length - 1]!.at + lifetimeMs - Date.now())),
          )
      },
      error: () => {
        if (active) set(null)
      },
    })
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', reset)
    return () => {
      active = false
      sub.unsubscribe()
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', reset)
    }
  }, [store, page, revision])
  async function remove(id: string) {
    if (
      !(await overlays.confirm({
        header: 'この質問と回答を削除しますか',
        message:
          '履歴から削除しても、チャット画面の内容は「新しいチャット」か戻る操作まで次の質問に使われる場合があります。',
        confirm: '削除',
        destructive: true,
      })) ||
      !store.active()
    )
      return
    try {
      await store.db.chats.delete(id)
    } catch {
      if (store.active()) overlays.toast('削除できませんでした。もう一度お試しください。', 'danger')
    }
  }
  const visible = rows?.filter((r) => r.at + lifetimeMs > Date.now())
  return (
    <Page title="チャット履歴" back={true}>
      <Hint>
        この端末で保存した質問と回答を新しい順に表示します。回答から48時間で期限が切れます。履歴を開いてもAIには送りません。
      </Hint>
      {rows === null ? (
        <ion-button onClick={() => refresh((x) => x + 1)}>読み込めませんでした。再試行</ion-button>
      ) : !visible ? (
        <Hint>読み込み中です。</Hint>
      ) : !visible.length ? (
        <Hint>保存した履歴はありません。</Hint>
      ) : (
        <ion-list inset={true}>
          {visible.slice(0, 10).map((r, i) => {
            const day = localDay(r.at)
            const safe = ![r.question, r.answer.text, r.answer.code ?? '', r.answer.notice ?? ''].some((t) =>
              containsCredential(t, settings),
            )
            return (
              <div key={r.id}>
                {(!i || day !== localDay(visible[i - 1]!.at)) && <ion-list-header>{day}</ion-list-header>}
                <ion-item>
                  <ion-label class="ion-text-wrap" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    <p>{fmtTime(r.at)}</p>
                    {safe ? (
                      <>
                        <h2>{r.question}</h2>
                        <AnswerMarkdown text={r.answer.text} settings={settings} />
                        {r.answer.code ? (
                          <CodeAnswer code={r.answer.code} />
                        ) : (
                          r.answer.notice && <p>{r.answer.notice}</p>
                        )}
                      </>
                    ) : (
                      'キーを含む可能性があるため表示できません。'
                    )}
                    <ion-button data-testid="chat-delete" fill="clear" color="danger" onClick={() => void remove(r.id)}>
                      削除
                    </ion-button>
                  </ion-label>
                </ion-item>
              </div>
            )
          })}
        </ion-list>
      )}
      {page > 0 && (
        <ion-button
          fill="clear"
          onClick={() => {
            set(undefined)
            go(page - 1)
          }}
        >
          新しい履歴
        </ion-button>
      )}
      {visible && visible.length > 10 && (
        <ion-button
          fill="clear"
          onClick={() => {
            set(undefined)
            go(page + 1)
          }}
        >
          古い履歴
        </ion-button>
      )}
    </Page>
  )
}
