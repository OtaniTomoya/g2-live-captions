import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type Discovery, discoverChesly } from '../chesly'
import { queryInbox } from '../chesly-inboxes'
import { redact, type Settings } from '../config'
import type { Mode } from '../modes'
import { evChecked, Hint, WarnCard } from './common'
import { useData, useEnv } from './env'
import { useExport } from './use-export'

type Edit = { mode: Mode; settings: Settings; clear: boolean }
type List = Extract<Discovery, { accounts: unknown }>['accounts']
const selectable = (a: List[number]) =>
  a.status === 'connected' && queryInbox.safeParse({ id: a.id, network: a.network }).success
export function InboxPanel({ mode, disabled }: { mode: Mode; disabled: boolean }) {
  const { settings } = useData()
  const [edit, open] = useState<Edit>()
  const grant = mode.inboxes
  useLayoutEffect(() => {
    open(undefined)
  }, [settings, mode, disabled])
  const linked = settings.chesly
  const count = grant && grant.revision === linked?.revision ? grant.accounts.length : 0
  return (
    <ion-list inset>
      <Hint>
        このモードで使う受信箱（Chesly）・{count}件。
        {disabled
          ? '先にモードを保存してください。'
          : settings.privateMode
            ? 'プライベートモードでは受信箱を利用できません。'
            : grant && !count
              ? '接続が変わりました。以前の許可は無効です。'
              : '新しい許可は次の会話から適用されます。'}
      </Hint>
      {!disabled && edit?.settings === settings && edit.mode === mode ? (
        <Picker edit={edit} close={() => open(undefined)} />
      ) : (
        <>
          {linked && !settings.privateMode && (
            <ion-button
              disabled={disabled}
              expand="block"
              fill="outline"
              onClick={() => open({ mode, settings, clear: false })}
            >
              受信箱を選ぶ
            </ion-button>
          )}
          {grant && (
            <ion-button
              disabled={disabled}
              expand="block"
              fill="clear"
              onClick={() => open({ mode, settings, clear: true })}
            >
              受信箱の許可を解除
            </ion-button>
          )}
        </>
      )}
    </ion-list>
  )
}
function Picker({ edit: { mode, settings, clear }, close }: { edit: Edit; close: () => void }) {
  const { store, overlays } = useEnv()
  const { active, anchor, lock, signal } = useExport(settings, close, () => {})
  const [rows, show] = useState<List>()
  const [selection, select] = useState<string[]>([])
  const [review, confirm] = useState(false)
  const [error, say] = useState('')
  const [busy, wait] = useState(false)
  const running = useRef(false)
  const current = () => active() && store.get().modes.find((m) => m.id === mode.id) === mode
  const chosen = rows?.filter((a) => selection.includes(a.id)) ?? []
  useLayoutEffect(() => {
    const timer = window.setTimeout(lock, 300000)
    return () => window.clearTimeout(timer)
  }, [signal])
  async function perform() {
    if (!current()) return lock()
    if (running.current) return
    running.current = true
    wait(true)
    say('')
    try {
      if (clear) {
        await store.setInboxes(settings, mode, undefined, current)
        overlays.toast('受信箱の許可を解除しました', 'success')
        return
      }
      const linked = settings.chesly
      if (!linked || settings.privateMode) return lock()
      const result = await discoverChesly({
        settings,
        token: linked.apiKey,
        current,
        signal,
        verify: () => store.vaultSettingsCurrent(settings),
        expected: linked.owner,
      })
      if (!current()) return lock()
      if ('error' in result || (rows && JSON.stringify(rows) !== JSON.stringify(result.accounts))) {
        show(undefined)
        select([])
        confirm(false)
        say('受信箱を確認できません。接続と受信箱を再確認してください。')
        return
      }
      if (!rows) {
        show(result.accounts)
        select(
          result.accounts
            .filter(
              (a) =>
                selectable(a) &&
                mode.inboxes?.revision === linked.revision &&
                mode.inboxes.accounts.some((b) => a.id === b.id && a.network === b.network),
            )
            .map((a) => a.id),
        )
        return
      }
      if (!review || !chosen.length || chosen.some((a) => !selectable(a))) return
      await store.setInboxes(
        settings,
        mode,
        {
          mode: mode.id,
          name: mode.name,
          revision: linked.revision,
          consent: crypto.randomUUID(),
          accounts: chosen.map(({ id, network }) => ({ id, network })),
        },
        current,
      )
      overlays.toast('受信箱の選択を保存しました', 'success')
    } catch {
      if (current()) say('保存できません。モードと設定を開き直してください。')
    } finally {
      running.current = false
      wait(false)
    }
  }
  return (
    <div ref={anchor}>
      <Hint>
        「{redact(mode.name, settings)}」
        {clear
          ? 'の受信箱の許可を解除します。'
          : review
            ? 'で以下の受信箱を利用できるようにします。ほかの受信箱は使いません。'
            : 'で利用する受信箱を選んでください。確認時に Chesly から全受信箱の一覧を取得します。本文は読みません。'}
      </Hint>
      {rows?.length === 0 && <Hint>受信箱がありません。</Hint>}
      {(review ? chosen : rows)?.map((a) => (
        <ion-item key={a.id}>
          <ion-label class="ion-text-wrap">
            {a.display_name ?? '名称なし'}
            <p style={{ overflowWrap: 'anywhere' }}>
              {a.network} ・ {a.id}
            </p>
            {!selectable(a) && <p>利用できません</p>}
          </ion-label>
          {!review && (
            <ion-checkbox
              aria-label={(a.display_name ?? '受信箱') + ' ' + a.id}
              disabled={busy || !selectable(a)}
              checked={selection.includes(a.id)}
              onionChange={(e: Event) => {
                if (!current() || running.current || !selectable(a)) return
                const checked = evChecked(e)
                select((prev) => [...prev.filter((i) => i !== a.id), ...(checked ? [a.id] : [])])
              }}
            />
          )}
        </ion-item>
      ))}
      {error && <WarnCard>{error}</WarnCard>}
      {rows && !review ? (
        <ion-button
          expand="block"
          disabled={busy || !chosen.length}
          onClick={() => {
            if (chosen.length) confirm(true)
          }}
        >
          選択内容を確認
        </ion-button>
      ) : (
        <ion-button expand="block" disabled={busy} onClick={() => void perform()}>
          {busy ? '処理中' : clear ? '許可を解除する' : review ? 'この受信箱を許可' : '一覧を取得'}
        </ion-button>
      )}
      <ion-button fill="clear" expand="block" onClick={lock}>
        選択を閉じる
      </ion-button>
    </div>
  )
}
