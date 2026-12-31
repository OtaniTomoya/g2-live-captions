import { useRef, useState } from 'preact/hooks'
import { unsafeExcerpt } from '../chesly-ask'
import type { Suggestion } from '../chesly-suggestions'
import type { Settings } from '../config'
import { createSuggestedTask, taskFields } from '../tasks'
import { evValue, Hint, WarnCard } from './common'
import { useEnv } from './env'

type Props = {
  items: Suggestion[]
  settings: Settings
  unchanged: () => Promise<boolean>
  current: () => boolean
  close: () => void
}
export function Suggestions({ items, settings, unchanged, current, close }: Props) {
  const { store } = useEnv()
  const [rows, set] = useState(() => items.map((item) => ({ ...item, saved: false })))
  const [busy, wait] = useState(false)
  const [error, say] = useState('')
  const running = useRef(false)
  async function add(index: number) {
    const row = rows[index]
    if (!row || row.saved || running.current) return
    if (!current()) return say('設定または許可を確認できないため追加を中止しました。')
    const parsed = taskFields.safeParse({ title: row.title, due: row.due, category: '個人', urgent: false })
    if (!parsed.success || row.due?.startsWith('0000-') || unsafeExcerpt(row.title, settings))
      return say('件名と期限を確認してください。認証情報を含む件名は使えません。')
    running.current = true
    wait(true)
    say('')
    try {
      if (!(await unchanged()) || !current()) return say('本文または許可を再確認できないため追加を中止しました。')
      const result = await createSuggestedTask(store.db, parsed.data, current)
      if (result !== 'saved')
        return say(result === 'duplicate' ? '同じ件名の未完了のやることがあります。' : '追加できませんでした。')
      set((prev) => prev.map((r, i) => (i === index ? { ...r, saved: true } : r)))
    } catch {
      say('保存結果を確認できません。やることの一覧を確認してください。')
    } finally {
      wait(false)
      running.current = false
    }
  }
  return (
    <>
      <Hint>
        {rows.length
          ? 'AIの候補です。引用と見比べて、自分の用事か、期限は正しいか確認してください。追加した件名・期限は「個人」のやることとしてグラス表示やバックアップの対象になります。期限当日はスマホとグラスに件名なしで通知します。'
          : '該当する候補はありません。'}
      </Hint>
      {rows.map((row, i) => {
        const patch = (change: Partial<Pick<Suggestion, 'title' | 'due'>>) => {
          if (!running.current && !row.saved)
            set((prev) => prev.map((r, j) => (i === j && !r.saved ? { ...r, ...change } : r)))
        }
        return (
          <div key={i}>
            <ion-item>
              <ion-label class="ion-text-wrap">
                <h2>
                  選択した本文の{row.source}件目 ・{' '}
                  {row.kind === 'promise'
                    ? '自分の約束'
                    : row.kind === 'request'
                      ? '相手からの依頼'
                      : '受信メールの期限'}
                </h2>
                <p style={{ whiteSpace: 'pre-wrap' }}>{row.quote}</p>
              </ion-label>
            </ion-item>
            <ion-item>
              <ion-input
                label="やること"
                labelPlacement="stacked"
                value={row.title}
                disabled={busy || row.saved}
                onionInput={(e: Event) => patch({ title: evValue(e) })}
              />
            </ion-item>
            <ion-item>
              <ion-label>期限（任意）</ion-label>
              <input
                aria-label="期限"
                type="date"
                style={{ color: 'inherit', background: 'transparent', font: 'inherit', border: 'none', minWidth: 0 }}
                value={row.due ?? ''}
                disabled={busy || row.saved}
                onInput={(e) => patch({ due: e.currentTarget.value || null })}
              />
            </ion-item>
            <ion-button expand="block" disabled={busy || row.saved} onClick={() => void add(i)}>
              {row.saved ? '追加済み' : 'このやることを追加'}
            </ion-button>
          </div>
        )
      })}
      {error && <WarnCard>{error}</WarnCard>}
      <ion-button expand="block" fill="clear" disabled={busy} onClick={close}>
        候補を閉じる
      </ion-button>
    </>
  )
}
