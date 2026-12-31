import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type Discovery, discoverChesly } from '../chesly'
import { type DailyLedger, readDaily, setDaily } from '../chesly-daily'
import { queryInbox } from '../chesly-inboxes'
import { dailyTarget } from '../chesly-run'
import { llmForUse, originOf, type Settings } from '../config'
import { inspectDigest } from '../digest-client'
import { digestOrigin } from '../providers'
import { dailyIdle, dailyStatus } from './chesly-schedule'
import { evChecked, Hint, WarnCard } from './common'
import { useEnv } from './env'
import { useExport } from './use-export'

export function DailySettings({ settings }: { settings: Settings }) {
  const { store, overlays } = useEnv()
  const [status, set] = useState<{ row: DailyLedger | undefined } | null>()
  const [edit, open] = useState<{ settings: Settings; generation: string | undefined }>()
  useLayoutEffect(() => {
    const sub = liveQuery(() => readDaily(store.db)).subscribe({ next: (row) => set({ row }), error: () => set(null) })
    return () => sub.unsubscribe()
  }, [store])
  if (!status) return status === null ? <WarnCard>自動登録の許可を確認できません。</WarnCard> : null
  const row = status.row
  if (edit?.settings === settings && edit.generation === row?.generation && !row?.grant)
    return <Approval settings={settings} generation={edit.generation} close={() => open(undefined)} />
  if (!settings.chesly && !row?.grant && !row?.last) return null
  return (
    <>
      <Hint>やることの自動登録 ・ {row?.grant ? 'オン（' + row.grant.accounts.length + '件の受信箱）' : 'オフ'}</Hint>
      {row?.last && <Hint>{dailyStatus(row.last)}。中断しても同じ日は再実行しません。</Hint>}
      {row?.grant ? (
        <ion-button
          expand="block"
          color="danger"
          fill="clear"
          onClick={() =>
            void setDaily(store.db, row.generation, null, store.active).catch(() =>
              overlays.toast('自動登録を停止できません。設定を確認してください。', 'danger'),
            )
          }
        >
          自動登録を停止
        </ion-button>
      ) : (
        settings.chesly &&
        !settings.privateMode && (
          <ion-button expand="block" onClick={() => open({ settings, generation: row?.generation })}>
            自動登録を設定
          </ion-button>
        )
      )}
    </>
  )
}
export function Approval({
  mail = false,
  settings,
  generation,
  close,
}: {
  mail?: boolean
  settings: Settings
  generation: string | undefined
  close: () => void
}) {
  const env = useEnv()
  const { store } = env
  const { anchor, active, signal, lock } = useExport(settings, close, () => {})
  const [preview, show] = useState<Extract<Discovery, { accounts: unknown }>>()
  const [ids, select] = useState<string[]>([])
  const [busy, wait] = useState(false)
  const running = useRef(false)
  const [error, say] = useState('')
  const service = mail ? settings.digest?.connection : undefined
  const provider = llmForUse(settings, 'actions')
  const [start] = useState(() => ({ wall: Date.now(), clock: performance.now() }))
  const fresh = () =>
    Date.now() >= start.wall && Date.now() - start.wall < 300000 && performance.now() - start.clock < 300000
  const current = () => active() && dailyIdle(env) && fresh()
  useLayoutEffect(() => {
    const timer = window.setTimeout(lock, 300000)
    const check = () => {
      if (!current()) lock()
    }
    const off = env.controller.subscribe(check)
    const detach = env.translate?.subscribe(check)
    return () => {
      off()
      detach?.()
      window.clearTimeout(timer)
    }
  }, [signal])
  async function perform() {
    if (!fresh()) return lock()
    if (running.current) return
    running.current = true
    wait(true)
    say('')
    try {
      const target = await dailyTarget(settings)
      const saved = settings.chesly
      if (!saved || !target || !current() || !env.controller.askPhone)
        return say('会話や翻訳を終了し、会話サポートとクイック操作のAI設定を確認してください。')
      const result = await discoverChesly({
        token: saved.apiKey,
        settings,
        expected: saved.owner,
        signal,
        current,
        verify: () => store.verifyChesly(settings, null),
      })
      if (!current()) return lock()
      if ('error' in result) throw Error()
      if (!preview) return show(result)
      if (JSON.stringify(preview) !== JSON.stringify(result)) throw Error()
      const accounts = result.accounts
        .filter((a) => ids.includes(a.id) && a.status === 'connected')
        .map(({ id, network }) => ({ id, network }))
      if (accounts.length !== ids.length || !ids.length || ids.length > 5) throw Error()
      const grant = { revision: saved.revision, target, accounts }
      if (mail) {
        if (!service || !settings.digest || service.origin !== digestOrigin()) throw Error()
        const result = await inspectDigest(
          { settings, current, signal, verify: () => store.verifyChesly(settings, null) },
          { origin: service.origin, apiKey: service.apiKey },
        )
        if (!result || result.pin !== service.pin || result.zone !== service.zone || !current()) throw Error()
        await store.approveDigest(
          settings,
          generation,
          { ...grant, service: settings.digest.revision, zone: service.zone },
          current,
        )
      } else await store.approveDaily(settings, generation, grant, current)
      close()
    } catch {
      if (!fresh()) return lock()
      if (active()) {
        show(undefined)
        select([])
        say('受信箱または保存状態が変わりました。許可を確認し直してください。')
      }
    } finally {
      wait(false)
      running.current = false
    }
  }
  return (
    <div ref={anchor}>
      <Hint>
        アプリを開いて会話・翻訳をしていないとき、{mail ? '朝の時間帯に' : '許可直後から'}
        1日1回、選んだ受信箱の個別チャットを調べます。直近24時間以内の最大5件、各10通・計6,000文字までの本文（個人情報を含む）をAIに送ります。最大5回の利用料がかかる場合があります。
      </Hint>
      {service ? (
        <WarnCard>
          朝メール専用の許可です。{service.origin}（{service.zone}{' '}
          の朝6時から正午前）へ、個人情報を含み得るAIの候補と期限を最大5件送り、サービスで設定した本人のメール宛に配信します。取り消せません。候補がない日や一部のみの場合も送ります。自動登録とは別料金になる場合があります。タスクは追加しません。中断時の再送はありません。宛先が自分だけであることを確認してください。
        </WarnCard>
      ) : (
        <Hint>
          約束・依頼・メールの期限を確認なしで最大5件「個人」に登録します。誤りや見落としがあります。グラス表示やバックアップの対象です。期限当日はスマホとグラスに件名なしで通知します。停止しても送信済みの内容と登録済みの用事は残ります。不要な項目は「やること」で削除してください。
        </Hint>
      )}
      {preview && provider && (
        <>
          <Hint>
            送信先　{originOf(provider.endpoint.baseUrl)}　{provider.model}。対象を1〜5件選んでください。
          </Hint>
          {preview.accounts.map(({ id, network, status, display_name }) => (
            <ion-item key={id}>
              <ion-checkbox
                disabled={
                  busy ||
                  status !== 'connected' ||
                  !queryInbox.safeParse({ id, network }).success ||
                  (!ids.includes(id) && ids.length >= 5)
                }
                checked={ids.includes(id)}
                onionChange={(e: Event) => {
                  if (!running.current)
                    select((prev) => (evChecked(e) ? [...new Set([...prev, id])] : prev.filter((v) => v !== id)))
                }}
              >
                <span class="ion-text-wrap">
                  {display_name} ・ {network} ・ {id}
                </span>
              </ion-checkbox>
            </ion-item>
          ))}
          {!preview.accounts.length && <Hint>受信箱がありません。</Hint>}
        </>
      )}
      {error && <WarnCard>{error}</WarnCard>}
      <ion-button expand="block" disabled={busy || (!!preview && !ids.length)} onClick={() => void perform()}>
        {preview
          ? mail
            ? '本人宛の朝メールを許可'
            : '再確認して自動登録を許可'
          : mail
            ? '朝メールの受信箱を取得'
            : '対象の受信箱を取得'}
      </ion-button>
      <ion-button expand="block" fill="clear" onClick={lock}>
        キャンセル
      </ion-button>
    </div>
  )
}
