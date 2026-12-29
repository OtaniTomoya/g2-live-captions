import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Settings } from '../config'
import { readVehicle } from '../tessie'
import type { vehicleSnapshot } from '../tessie-state'
import { evChecked, evValue, Hint, Page, WarnCard } from './common'
import { useData, useEnv } from './env'
import { useExport } from './use-export'

const issues = {
  access: 'Tessie のトークンと権限を確認してください。',
  missing: '車両が見つかりません。車台番号を確認してください。',
  rate: '利用上限に達しました。時間をおいてください。',
  unsafe: '車台番号と Tessie 専用のトークンを確認してください。',
  unavailable: '車両情報を取得できません。接続先や車両の状態を確認してください。',
  cancelled: '設定が変わりました。アプリを開き直してください。',
}
const charging = {
  charging: '充電中',
  stopped: '充電停止',
  complete: '充電完了',
  disconnected: '未接続',
  unknown: '充電状況不明',
}
const date = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'medium' })
function stamp(at: number, received: number) {
  return date.format(at) + (received - at >= 300000 ? '（取得時点で5分以上前）' : '')
}
type Snapshot = NonNullable<ReturnType<typeof vehicleSnapshot>>
export function TessiePage() {
  const { controller } = useEnv()
  const { settings } = useData()
  const [editor, open] = useState<Settings>()
  return (
    <Page title="車両の状態（Tessie）" back>
      {controller.demo ? (
        <Hint>デモでは車両情報を取得できません。</Hint>
      ) : settings.privateMode ? (
        <Hint>プライベートモード中は車両情報を取得できません。</Hint>
      ) : editor === settings ? (
        <Vehicle settings={settings} close={() => open(undefined)} />
      ) : (
        <>
          <Hint>
            自分の Tesla 1台の状態を Tessie
            から取得します。車台番号と専用のアクセストークンを用意してください。この画面を離れるか5分経過すると入力内容と取得結果を消去します。
          </Hint>
          <ion-button expand="block" onClick={() => open(settings)}>
            車両情報を入力
          </ion-button>
        </>
      )}
    </Page>
  )
}
function Vehicle({ settings, close }: { settings: Settings; close: () => void }) {
  const { store } = useEnv()
  const { signal, active: foreground, anchor, lock } = useExport(settings, close, () => {})
  const [started] = useState(() => ({ wall: Date.now(), clock: performance.now() }))
  const active = () =>
    foreground() &&
    Date.now() >= started.wall &&
    Date.now() - started.wall < 300000 &&
    performance.now() - started.clock < 300000
  const [error, say] = useState('')
  const [busy, wait] = useState(false)
  const [agreed, agree] = useState(false)
  const [vehicle, show] = useState<Snapshot & { received: number }>()
  const running = useRef(false)
  const token = useRef('')
  const vin = useRef('')
  const keyInput = useRef<HTMLIonInputElement | null>(null)
  const idInput = useRef<HTMLIonInputElement | null>(null)
  function clear() {
    token.current = ''
    vin.current = ''
    if (keyInput.current) keyInput.current.value = ''
    if (idInput.current) idInput.current.value = ''
  }
  useLayoutEffect(() => {
    const timer = window.setTimeout(lock, 300000)
    return () => {
      window.clearTimeout(timer)
      clear()
    }
  }, [signal])
  async function read() {
    if (!active()) return lock()
    if (running.current || !agreed) return
    running.current = true
    wait(true)
    show(undefined)
    say('')
    if (keyInput.current) keyInput.current.value = ''
    if (idInput.current) idInput.current.value = ''
    const result = await readVehicle({
      settings,
      signal,
      vin: vin.current,
      token: token.current,
      current: active,
      verify: () => store.vaultSettingsCurrent(settings),
    })
    if (!active()) return lock()
    if ('error' in result) {
      clear()
      agree(false)
      say(issues[result.error])
    } else show({ ...result.vehicle, received: Date.now() })
    running.current = false
    wait(false)
  }
  return (
    <div ref={anchor}>
      <ion-list inset>
        {!vehicle && !busy && (
          <>
            <Hint>
              送信先は api.tessie.com
              です。車台番号は通信先のパスに含まれます。応答には位置情報も含まれる場合がありますが、保存しません。
            </Hint>
            <ion-item>
              <ion-input
                label="車台番号（VIN）"
                labelPlacement="stacked"
                ref={idInput}
                type="password"
                autocomplete="off"
                autocapitalize="characters"
                autocorrect="off"
                spellcheck={false}
                onionInput={(e: Event) => {
                  if (active() && !running.current) vin.current = evValue(e)
                }}
              />
            </ion-item>
            <ion-item>
              <ion-input
                label="Tessie アクセストークン"
                labelPlacement="stacked"
                ref={keyInput}
                type="password"
                autocomplete="off"
                autocapitalize="off"
                autocorrect="off"
                spellcheck={false}
                onionInput={(e: Event) => {
                  if (active() && !running.current) token.current = evValue(e)
                }}
              />
            </ion-item>
            <ion-item>
              <ion-checkbox checked={agreed} onionChange={(e: Event) => agree(evChecked(e))}>
                自分の車両の情報と専用トークンを Tessie に送ります
              </ion-checkbox>
            </ion-item>
          </>
        )}
        {vehicle && (
          <>
            <Hint>
              車台番号の末尾 {vin.current.slice(-4)}{' '}
              の記録です。最新の状態と異なる場合があります。各項目の記録日時を確認してください。
            </Hint>
            <ion-item>
              <ion-label class="ion-text-wrap">
                残量 {vehicle.percent}% ・ {charging[vehicle.charging]}
                <p>航続距離の目安 {vehicle.km} km</p>
                <p>{stamp(vehicle.batteryAt, vehicle.received)}</p>
              </ion-label>
            </ion-item>
            <ion-item>
              <ion-label class="ion-text-wrap">
                {vehicle.locked ? '施錠済み' : '解錠済み'}
                <p>{stamp(vehicle.lockAt, vehicle.received)}</p>
              </ion-label>
            </ion-item>
            <ion-item>
              <ion-label class="ion-text-wrap">
                空調 {vehicle.climate === null ? '不明' : vehicle.climate ? 'オン' : 'オフ'}
                <p>{vehicle.climateAt && stamp(vehicle.climateAt, vehicle.received)}</p>
              </ion-label>
            </ion-item>
          </>
        )}
        {error && <WarnCard>{error}</WarnCard>}
        <ion-button expand="block" disabled={busy || !agreed} onClick={() => void read()}>
          {busy ? '取得中' : vehicle ? '状態を更新' : '車両の状態を取得'}
        </ion-button>
        <ion-button expand="block" fill="clear" onClick={lock}>
          閉じて消去
        </ion-button>
      </ion-list>
    </div>
  )
}
