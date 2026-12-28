import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { archiveOrigin } from '../providers'
import { eligible, grace, periods, type Retention, readPolicy, reconcile, resetInvalidPolicy } from '../retention'
import { Hint, Page, WarnCard } from './common'
import { useEnv } from './env'
import { inTransition } from './nav'

const failed = '保存期間を確認できませんでした。再びアプリを開くと再試行します。設定で自動削除を停止できます。'
export function useRetentionHold(id: string | undefined) {
  const { db } = useEnv().store
  useLayoutEffect(() => {
    if (!id) return
    const token = Symbol()
    db.retentionHolds.set(token, id)
    return () => {
      db.retentionHolds.delete(token)
      if (![...db.retentionHolds.values()].includes(id)) db.retentionChanges.dispatchEvent(new Event('released'))
    }
  }, [db, id])
}
export function useRetention() {
  const { store, overlays } = useEnv()
  useLayoutEffect(() => {
    let timer: number | undefined
    let mounted = true
    const changes = (event: Event) => {
      if (!mounted || !store.active()) return
      const { added, removed } = (event as CustomEvent<{ added: number; removed: number }>).detail
      if (removed) void store.refreshSessions()
      overlays.toast(
        [
          added ? `会話${added}件を7日後に削除予定です。設定で取り消せます。` : '',
          removed ? `保存期間を過ぎた会話${removed}件を削除しました。` : '',
        ].join(''),
      )
    }
    const stop = () => window.clearInterval(timer)
    const check = () => {
      if (store.active() && !document.hidden)
        void reconcile(store.db).catch(() => {
          if (mounted && store.active()) {
            store.db.retentionChanges.dispatchEvent(new Event('failed'))
            overlays.toast(failed, 'danger')
          }
        })
    }
    const start = () => {
      stop()
      if (document.hidden) return
      check()
      timer = window.setInterval(check, 3600000)
    }
    store.db.retentionChanges.addEventListener('change', changes)
    document.addEventListener('visibilitychange', start)
    window.addEventListener('pageshow', start)
    window.addEventListener('pagehide', stop)
    start()
    return () => {
      mounted = false
      stop()
      store.db.retentionChanges.removeEventListener('change', changes)
      document.removeEventListener('visibilitychange', start)
      window.removeEventListener('pageshow', start)
      window.removeEventListener('pagehide', stop)
    }
  }, [store, overlays])
}
const label = (days: number) => (days ? `${days}日` : '無期限')
export function RetentionPage() {
  const { store, nav, overlays } = useEnv()
  const { db } = store
  const [version, retry] = useState(0)
  const [policy, set] = useState<(Retention & { titles: Map<string, string | undefined> | null }) | null>()
  const [error, fail] = useState(false)
  const [busy, lock] = useState(false)
  const guard = useRef(false)
  useLayoutEffect(() => {
    const sub = liveQuery(async () => {
      const saved = await readPolicy(db)
      if (!saved) return null
      const rows = await eligible(db, saved.days, Date.now()).catch(() => null)
      if (!rows) return { ...saved, titles: null }
      const titles = new Map(rows.map((row) => [row.id, row.title]))
      return { ...saved, titles, pending: saved.pending.filter((p) => titles.has(p.id)) }
    }).subscribe({
      next: (value) => set(value),
      error: () => fail(true),
    })
    return () => sub.unsubscribe()
  }, [db, version])
  async function select(event: Event, days: Retention['days']) {
    if (guard.current || (policy === undefined && !error)) return
    const page = (event.currentTarget as HTMLElement).closest<HTMLElement>('.ion-page')
    const active = () =>
      store.active() &&
      nav.current() === 'settings' &&
      !!page?.isConnected &&
      !inTransition(page) &&
      !page.closest('[hidden],.ion-page-hidden,.tab-hidden') &&
      !document.hidden
    guard.current = true
    lock(true)
    try {
      if (error) {
        if (days !== 0) return
        const cleared = await resetInvalidPolicy(db, active)
        if (active()) {
          overlays.toast(
            cleared
              ? '保存期間を無期限に戻しました。'
              : '設定は変更していません。自動削除を止めるには「無期限」を選んでください。',
          )
          fail(false)
          set(undefined)
          retry(version + 1)
        }
        return
      }
      if (days) {
        const count = (await eligible(db, days, Date.now())).length
        if (
          !active() ||
          !(await overlays.confirm({
            header: `会話の保存期間を${label(days)}にしますか`,
            message:
              `現在の対象は${count}件です。今後も全モードで、期限を過ぎた会話を検出してから7日後に、保存した音声・文字起こし・ヒント・議事録・要約・関連するやることを自動削除します。削除後は元に戻せません。` +
              (archiveOrigin() ? 'クラウドに保管した録音は「保存した音声」で別途削除してください。' : ''),
            confirm: '自動削除を設定',
            destructive: true,
          }))
        )
          return
      }
      if (!active()) return
      const result = await reconcile(db, { days, revision: policy?.revision, active })
      if (store.active())
        overlays.toast(
          result?.added
            ? `会話${result.added}件を7日後に削除予定です。設定で取り消せます。`
            : days
              ? '保存期間を設定しました。'
              : '自動削除を停止しました。',
        )
    } catch {
      if (store.active()) overlays.toast('保存期間を変更できませんでした。現在の設定を確認してください。', 'danger')
    } finally {
      guard.current = false
      lock(false)
    }
  }
  return (
    <Page title="会話の保存期間" back={true}>
      <Hint>
        Obsidian用に保管したノートは残ります。会話を終了した日時から数えます。未終了の会話、未完了のやることがある会話、ホームで直接追加したやることは削除しません。会話の詳細や関連するやることの編集画面を開いている間は削除を保留します。端末の時計を使い、アプリを開いたときや使用中に確認します。
      </Hint>
      <Hint>
        削除予定になってから7日間は会話を利用できます。削除予定日時以降の確認で、前回から24時間を超えているか時計が戻っている場合は、一度だけ7日間延長します。削除前に「無期限」に戻すとすべての予定を取り消せます。保存期間を変更すると猶予期間が始めからになります。
      </Hint>
      {error ? (
        <WarnCard
          action={
            <>
              <ion-button
                disabled={busy}
                onClick={() => {
                  fail(false)
                  set(undefined)
                  retry(version + 1)
                }}
              >
                再試行
              </ion-button>
              <ion-button disabled={busy} data-testid="retention-reset" onClick={(e: Event) => void select(e, 0)}>
                壊れた設定を無期限に戻す
              </ion-button>
            </>
          }
        >
          保存期間を読み込めません。設定が壊れている場合は、会話を残して自動削除だけを停止できます。
        </WarnCard>
      ) : policy === undefined ? (
        <Hint>読み込んでいます…</Hint>
      ) : (
        <>
          <ion-list inset={true}>
            {periods.map((days) => {
              const selected = days === (policy?.days ?? 0)
              return (
                <ion-item
                  key={days}
                  button={true}
                  disabled={busy || selected}
                  data-period={days}
                  onClick={(e: Event) => void select(e, days)}
                >
                  <ion-label>{label(days)}</ion-label>
                  {selected && <ion-note slot="end">設定中</ion-note>}
                </ion-item>
              )
            })}
          </ion-list>
          {policy?.titles === null ? (
            <WarnCard action={<ion-button onClick={() => retry(version + 1)}>再試行</ion-button>}>
              削除予定を読み込めません。「無期限」に戻すと自動削除を停止できます。
            </WarnCard>
          ) : (
            <ion-list inset={true}>
              <ion-item-divider>削除予定　{policy?.pending.length ?? 0}件</ion-item-divider>
              {policy?.pending.map((p) => (
                <ion-item key={p.id}>
                  <ion-label style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                    {policy.titles?.get(p.id) || `${new Date(p.end).toLocaleString('ja-JP')} 終了`}
                    <p>{new Date(p.since + grace).toLocaleString('ja-JP')} 以降に削除</p>
                  </ion-label>
                </ion-item>
              ))}
            </ion-list>
          )}
        </>
      )}
    </Page>
  )
}

export function RetentionNotice({ id }: { id: string }) {
  const { db } = useEnv().store
  const [notice, show] = useState('')
  useLayoutEffect(() => {
    const sub = liveQuery(async () => (await readPolicy(db))?.pending.find((row) => row.id === id)).subscribe({
      next: (item) =>
        show(
          item
            ? `${new Date(item.since + grace).toLocaleString('ja-JP')} 以降に削除予定です。詳細画面を開いている間は自動削除を保留します。取り消すには設定の「会話の保存期間」を「無期限」に戻してください。`
            : '',
        ),
      error: () => show('削除予定を確認できません。設定の「会話の保存期間」を確認してください。'),
    })
    return () => sub.unsubscribe()
  }, [db, id])
  return notice ? (
    <ion-item>
      <ion-label style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{notice}</ion-label>
    </ion-item>
  ) : null
}
