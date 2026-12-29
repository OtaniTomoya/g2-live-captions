import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { containsCredential, homeKeyConflict, homeRecord, type Settings } from '../config'
import { choices, type Device } from '../home-actions'
import { inspect, payload } from '../home-command'
import { probeHomeDevice } from '../home-read'
import { homeOrigin } from '../providers'
import { evChecked, evValue, Hint, Page, WarnCard } from './common'
import { useData, useEnv } from './env'
import { useExport } from './use-export'

type Choice = NonNullable<Settings['home']>['devices'][number]
type Edit = { settings: Settings } & (
  | { kind: 'add' | 'disconnect' }
  | { kind: 'toggle' | 'remove' | 'status'; device: Choice }
)
const issues = {
  access: 'トークンと機器の権限を確認してください。',
  cancelled: '設定が変わりました。アプリを開き直してください。',
  missing: '機器が見つかりません。エンティティIDを確認してください。',
  rate: '利用上限に達しました。時間をおいてください。',
  unsafe: '接続先とトークン、機器の設定を確認してください。',
  unavailable: '機器の状態を取得できません。接続と機器の種類を確認してください。',
}
export function HomeAssistantPage() {
  const { settings } = useData()
  const { controller } = useEnv()
  const [edit, open] = useState<Edit>()
  const account = settings.home
  const site = homeOrigin()
  const usable = site && (!account || site === account.origin) && !settings.privateMode
  return (
    <Page title="Home Assistant" back>
      {controller.demo ? (
        <Hint>デモでは連携できません。</Hint>
      ) : edit?.settings === settings ? (
        edit.kind === 'status' ? (
          <DeviceStatus settings={settings} device={edit.device} close={() => open(undefined)} />
        ) : (
          <Editor edit={edit} close={() => open(undefined)} />
        )
      ) : (
        <>
          <Hint>
            {account ? '連携済みです。機器ごとに利用を許可してください。' : '未連携です。機器を1台ずつ登録します。'}
          </Hint>
          {!usable && (
            <WarnCard>
              {settings.privateMode
                ? 'プライベートモード中は機器を利用できません。'
                : '接続先が一致しません。専用版の設定を確認してください。'}
            </WarnCard>
          )}
          {account && (
            <Hint>
              操作中に画面を閉じても送信済みの操作は取り消せません。結果が不明な場合は再操作の前に Home Assistant
              で確認してください。
            </Hint>
          )}
          {account?.devices.map((device) => (
            <ion-list key={device.entity} inset>
              <ion-item>
                <ion-label class="ion-text-wrap">
                  {device.label}
                  <p>{device.entity}</p>
                </ion-label>
                <ion-note slot="end">{device.enabled ? '許可済み' : '無効'}</ion-note>
              </ion-item>
              {device.enabled && usable && (
                <ion-button expand="block" fill="outline" onClick={() => open({ kind: 'status', device, settings })}>
                  状態を確認
                </ion-button>
              )}
              <ion-button
                expand="block"
                fill="clear"
                disabled={!device.enabled && !usable}
                onClick={() => open({ kind: 'toggle', device, settings })}
              >
                {device.enabled ? '無効にする' : 'この機器を許可'}
              </ion-button>
              <ion-button
                color="danger"
                expand="block"
                fill="clear"
                onClick={() => open({ kind: 'remove', device, settings })}
              >
                登録を削除
              </ion-button>
            </ion-list>
          ))}
          {usable && (
            <ion-button
              expand="block"
              fill="outline"
              disabled={account?.devices.length === 32}
              onClick={() => open({ kind: 'add', settings })}
            >
              機器を追加
            </ion-button>
          )}
          {account && (
            <ion-button
              expand="block"
              color="danger"
              fill="clear"
              onClick={() => open({ kind: 'disconnect', settings })}
            >
              連携を解除
            </ion-button>
          )}
        </>
      )}
    </Page>
  )
}
function Editor({ edit, close }: { edit: Edit; close: () => void }) {
  const { settings } = edit
  const account = settings.home
  const { store } = useEnv()
  const { active, anchor, signal, lock } = useExport(settings, close, () => {})
  const secret = useRef('')
  const input = useRef<HTMLIonInputElement | null>(null)
  const [origin, site] = useState(account?.origin ?? '')
  const [entity, id] = useState('')
  const [label, name] = useState('')
  const [busy, wait] = useState(false)
  const [error, say] = useState('')
  const running = useRef(false)
  const add = edit.kind === 'add'
  const chosen = 'device' in edit ? edit.device : undefined
  const enable = edit.kind === 'toggle' && !edit.device.enabled
  function clear() {
    secret.current = ''
    if (input.current) input.current.value = ''
  }
  useLayoutEffect(() => clear, [])
  async function perform() {
    if (!active() || running.current) return
    running.current = true
    wait(true)
    say('')
    try {
      let next: Settings['home'] = null
      if (add) {
        const token = account?.apiKey ?? secret.current
        clear()
        const result = homeRecord.safeParse({
          origin,
          apiKey: token,
          revision: crypto.randomUUID(),
          devices: [...(account?.devices ?? []), { entity, label, enabled: false }],
        })
        if (
          settings.privateMode ||
          origin !== homeOrigin() ||
          !result.success ||
          homeKeyConflict(token, settings) ||
          [label, entity].some(
            (v) => containsCredential(v, settings) || containsCredential(v.normalize('NFKC'), settings),
          )
        )
          return say('接続先、専用トークン、重複のない機器名とIDを確認してください。')
        const read = await probeHomeDevice({
          settings,
          origin,
          token,
          entity,
          signal,
          current: active,
          verify: () => store.vaultSettingsCurrent(settings),
        })
        if (!active()) return
        if ('error' in read) return say(issues[read.error])
        next = result.data
      } else if (chosen && account) {
        if (enable && (settings.privateMode || homeOrigin() !== account.origin)) return
        next = {
          ...account,
          revision: crypto.randomUUID(),
          devices:
            edit.kind === 'remove'
              ? account.devices.filter((d) => d !== chosen)
              : account.devices.map((d) => (d === chosen ? { ...d, enabled: !d.enabled } : d)),
        }
      }
      await store.updateVaultConnection(settings, active, (s) => ({ ...s, home: next }))
    } catch {
      if (active()) say('端末に保存できません。アプリを開き直し、設定を確認してください。')
    } finally {
      running.current = false
      wait(false)
    }
  }
  return (
    <div ref={anchor}>
      <ion-list inset>
        {add ? (
          <>
            <Hint>
              接続先は {homeOrigin()}{' '}
              です。入力した機器の状態を取得し、成功すると端末に保存します。新しい機器は無効です。
            </Hint>
            {!account && (
              <>
                <Hint>
                  専用ユーザーの長期アクセストークンを使用してください。登録していない機器も操作できる権限を持つ場合があります。
                </Hint>
                <ion-item>
                  <ion-input
                    label="サーバーのアドレス"
                    labelPlacement="stacked"
                    value={origin}
                    disabled={busy}
                    autocapitalize="off"
                    onionInput={(e: Event) => site(evValue(e))}
                  />
                </ion-item>
                <ion-item>
                  <ion-input
                    ref={input}
                    label="長期アクセストークン"
                    labelPlacement="stacked"
                    type="password"
                    autocomplete="off"
                    spellcheck={false}
                    autocorrect="off"
                    autocapitalize="off"
                    disabled={busy}
                    onionInput={(e: Event) => {
                      if (active() && !running.current) secret.current = evValue(e)
                    }}
                  />
                </ion-item>
              </>
            )}
            <ion-item>
              <ion-input
                label="エンティティID"
                labelPlacement="stacked"
                placeholder="light.desk"
                value={entity}
                disabled={busy}
                autocapitalize="off"
                onionInput={(e: Event) => id(evValue(e))}
              />
            </ion-item>
            <ion-item>
              <ion-input
                label="機器名"
                labelPlacement="stacked"
                value={label}
                disabled={busy}
                onionInput={(e: Event) => name(evValue(e))}
              />
            </ion-item>
          </>
        ) : chosen ? (
          <Hint>
            {chosen.label}（{chosen.entity}）
            {edit.kind === 'remove'
              ? 'の登録をこの端末から削除します。'
              : enable
                ? 'の状態取得と操作を許可します。'
                : 'を無効にします。'}
          </Hint>
        ) : (
          <Hint>この端末からトークンと機器の登録を削除します。Home Assistant 側でもトークンを失効させてください。</Hint>
        )}
        {error && <WarnCard>{error}</WarnCard>}
        <ion-button expand="block" disabled={busy} onClick={() => void perform()}>
          {busy
            ? '処理中'
            : add
              ? '接続を確認して登録'
              : enable
                ? '利用を許可する'
                : edit.kind === 'remove'
                  ? '削除する'
                  : edit.kind === 'disconnect'
                    ? '解除する'
                    : '無効にする'}
        </ion-button>
        <ion-button expand="block" fill="clear" onClick={lock}>
          キャンセル
        </ion-button>
      </ion-list>
    </div>
  )
}

const states = {
  on: 'オン',
  off: 'オフ',
  open: '開',
  closed: '閉',
  opening: '開動作中',
  closing: '閉動作中',
  idle: '待機中',
  playing: '再生中',
  paused: '一時停止',
  standby: 'スタンバイ',
  buffering: '読み込み中',
  heat: '暖房',
  cool: '冷房',
  heat_cool: '冷暖房',
  auto: '自動',
  dry: '除湿',
  fan_only: '送風',
  locked: '施錠済み',
  unlocked: '解錠済み',
  locking: '施錠中',
  unlocking: '解錠中',
  jammed: '動作不良',
  disarmed: '警戒解除',
  armed_home: '在宅警戒',
  armed_away: '外出警戒',
  armed_night: '夜間警戒',
  armed_vacation: '長期不在警戒',
  armed_custom_bypass: '個別警戒',
  pending: '発報待ち',
  arming: '警戒開始中',
  disarming: '警戒解除中',
  triggered: '発報中',
}
function describe(device: Device) {
  const extra =
    device.position != null
      ? '（開度 ' + device.position + '%）'
      : device.climate?.temperature != null
        ? '（設定温度 ' + device.climate.temperature + '）'
        : ''
  return states[device.state] + extra
}
function DeviceStatus({ settings, device, close }: { settings: Settings; device: Choice; close: () => void }) {
  const { store } = useEnv()
  const [review, setReview] = useState<Extract<Awaited<ReturnType<typeof inspect>>, { send: unknown }>>()
  const [agreed, agree] = useState(false)
  const [selected, select] = useState<number>()
  const [temperature, change] = useState('')
  const pin = useRef<HTMLIonInputElement | null>(null)
  const secret = useRef('')
  const busy = useRef(false)
  function clear() {
    secret.current = ''
    if (pin.current) pin.current.value = ''
  }
  useLayoutEffect(() => clear, [])
  const [message, show] = useState('状態を取得しています。')
  const { active, anchor, signal, lock } = useExport(settings, close, async () => {
    const result = await inspect({
      settings,
      entity: device.entity,
      revision: settings.home?.revision ?? '',
      signal,
      current: active,
      verify: () => store.vaultSettingsCurrent(settings),
    })
    if (active() && 'send' in result) setReview(result)
    if (active()) show('error' in result ? issues[result.error] : '取得時の状態は' + describe(result.device) + 'です。')
  })
  useLayoutEffect(() => {
    if (!review) return
    const timer = window.setTimeout(() => {
      if (busy.current || !active()) return
      busy.current = true
      clear()
      setReview(undefined)
      show('確認期限が切れました。状態を取得し直してください。')
    }, 60000)
    return () => window.clearTimeout(timer)
  }, [review])
  const options = review ? choices(review.device) : []
  const action = selected !== undefined ? options[selected] : undefined
  const climate = review?.device.climate
  async function confirm() {
    if (!agreed || !active() || busy.current || !review || selected === undefined) return
    const input = { index: selected, code: secret.current, temperature }
    clear()
    if (!payload(device.entity, review.device, input)) return show('入力内容を確認してください。')
    busy.current = true
    setReview(undefined)
    show('状態を再確認しています。送信後に画面を閉じても操作は取り消せません。')
    try {
      const result = await review.send(input)
      if (!active()) return
      if (result === 'expired' || result === 'invalid') show('送信しませんでした。状態と入力を確認し直してください。')
      else if (result === 'uncertain') show('操作結果は不明です。再操作の前に Home Assistant で確認してください。')
      else show('要求を受け付けました。再取得時の状態は' + describe(result) + 'です。実際の動作を確認してください。')
    } catch {
      if (active()) show('操作結果は不明です。Home Assistant で確認してください。')
    }
  }
  return (
    <div ref={anchor}>
      <ion-list inset>
        <ion-item>
          <ion-label class="ion-text-wrap">
            {device.label}
            <p>{device.entity}</p>
          </ion-label>
        </ion-item>
        <Hint>{message}</Hint>
        {review &&
          (action ? (
            <>
              <WarnCard>
                {settings.home?.origin} の {device.label}（{device.entity}）で「{action.label}
                」を実行します。機器の割り当てや連動する自動処理、周囲の安全を確認してください。送信後は取り消せません。
              </WarnCard>
              {action.code && (
                <ion-item>
                  <ion-input
                    ref={pin}
                    label={review.device.domain === 'lock' ? '鍵のコード' : '警報コード'}
                    type="password"
                    autocomplete="off"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck={false}
                    onionInput={(e: Event) => {
                      if (active() && !busy.current) secret.current = evValue(e)
                    }}
                  />
                </ion-item>
              )}
              {action.service === 'set_temperature' && climate && (
                <>
                  <Hint>
                    現在の設定は {climate.temperature} です。Home Assistant の温度単位を確認し、{climate.min_temp} ～{' '}
                    {climate.max_temp} で指定してください。
                  </Hint>
                  <ion-item>
                    <ion-input
                      label="目標温度"
                      inputmode="decimal"
                      value={temperature}
                      onionInput={(e: Event) => change(evValue(e))}
                    />
                  </ion-item>
                </>
              )}
              <Hint>前回の結果が不明な場合は再操作の前に Home Assistant で確認してください。</Hint>
              <ion-item>
                <ion-checkbox data-home-agree="" checked={agreed} onionChange={(e: Event) => agree(evChecked(e))}>
                  安全を確認し、重複操作でないことを確認しました
                </ion-checkbox>
              </ion-item>
              <ion-button disabled={!agreed} expand="block" color="danger" onClick={() => void confirm()}>
                確認して実行
              </ion-button>
            </>
          ) : (
            <>
              {options.length === 0 ? (
                <Hint>現在の状態で使える操作はありません。</Hint>
              ) : (
                <Hint>60秒以内に操作を選び、内容を確認してください。</Hint>
              )}
              {options.map((item, i) => (
                <ion-button key={item.service + item.mode} expand="block" fill="outline" onClick={() => select(i)}>
                  {item.label}
                </ion-button>
              ))}
            </>
          ))}
        <ion-button expand="block" onClick={lock}>
          閉じる
        </ion-button>
      </ion-list>
    </div>
  )
}
