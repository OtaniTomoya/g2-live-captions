import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { scriptServiceRecord } from '../config'
import { scriptOrigin } from '../providers'
import { type ScriptSnapshot, scriptSnapshot } from '../script'
import { changed, type RemoteScript, safeScript, transfer, uncertain } from '../script-transfer'
import { evValue, Hint } from './common'
import { useData, useEnv } from './env'
import type { useWrite } from './tasks'

interface Props {
  base: ScriptSnapshot | undefined
  lifetime: AbortSignal | undefined
  disabled: boolean
  run: ReturnType<typeof useWrite>['run']
  apply: (text: string, signal: AbortSignal, active: () => boolean) => Promise<boolean>
}
export function ScriptTransfer({ base, lifetime, disabled, run, apply }: Props) {
  const { store, controller, overlays } = useEnv()
  const { settings } = useData()
  const service = settings.scriptService
  const origin = controller.demo ? undefined : scriptOrigin()
  const [key, edit] = useState('')
  const [preview, show] = useState<RemoteScript>()
  const [message, say] = useState('')
  const [loading, load] = useState(false)
  const anchor = useRef<HTMLDivElement>(null)
  const pending = useRef<AbortController | undefined>(undefined)
  const ready = service && service.origin === origin
  const current = () => store.get().settings
  useLayoutEffect(() => {
    const page = anchor.current?.closest('.ion-page')
    const leave = () => {
      pending.current?.abort()
      show(undefined)
      edit('')
      say('')
    }
    page?.addEventListener('ionViewWillLeave', leave)
    lifetime?.addEventListener('abort', leave)
    return () => {
      page?.removeEventListener('ionViewWillLeave', leave)
      lifetime?.removeEventListener('abort', leave)
      leave()
    }
  }, [settings, origin, lifetime, base?.revision, base?.generation])
  if (!origin && !service) return null
  const act = (what: 'save' | 'forget' | 'fetch' | 'delete' | 'apply') => (e: Event) =>
    void run(e, async (active) => {
      if (
        !active() ||
        !lifetime ||
        lifetime.aborted ||
        disabled ||
        !base ||
        pending.current ||
        current().scriptService !== service
      )
        return null
      const operation = new AbortController()
      pending.current = operation
      const signal = AbortSignal.any([operation.signal, lifetime])
      const valid = () => active() && !signal.aborted && current() === settings
      say('')
      try {
        if (what === 'forget' || what === 'save') {
          const next = what === 'save' ? scriptServiceRecord.safeParse({ origin, apiKey: key.trim() }).data : null
          if (next === undefined) {
            say('台本転送専用キーの形式を確認してください。')
            return null
          }
          if (
            !(await overlays.confirm({
              signal,
              header: next ? '台本転送専用キーを保存しますか' : '台本転送専用キーを削除しますか',
              message: next
                ? next.origin + ' から台本を取得・削除するため、この端末にキーを保存します。'
                : 'サーバーにある台本は残ります。',
              confirm: next ? '保存' : '削除',
              destructive: !next,
            }))
          )
            return null
          if (!valid()) return null
          await store.update((s) => {
            if (!valid() || s.scriptService !== service) throw new Error()
            return { ...s, scriptService: next }
          })
          return null
        }
        if (!service || !ready || controller.demo || scriptOrigin() !== service.origin) return null
        if (what === 'apply') {
          if (preview && safeScript(preview.body, current()) && (await apply(preview.body, signal, valid))) {
            show(undefined)
            say('編集欄に取り込みました。端末に残すには「台本を保存」を押してください。')
          }
          return null
        }
        if (what === 'delete') {
          const unchanged = async () => {
            const latest = await scriptSnapshot(store.db)
            if (!valid()) return false
            if (latest.generation === base.generation && latest.revision === base.revision) return true
            show(undefined)
            say(changed)
            return false
          }
          if (!preview || !(await unchanged())) return null
          if (
            !(await overlays.confirm({
              signal,
              header: 'サーバーの台本を削除しますか',
              message: '表示した版だけを削除します。端末に保存した台本と編集中の内容は残ります。',
              confirm: '削除',
              destructive: true,
            })) ||
            !(await unchanged())
          )
            return null
        }
        if (!valid()) return null
        load(true)
        show(undefined)
        const result = await transfer(service, current, signal, what === 'delete' ? preview : undefined)
        if (!valid()) {
          if (what === 'delete' && active()) say(uncertain)
          return null
        }
        if (typeof result === 'string' || result === null) say(result ?? 'サーバーの台本を削除しました。')
        else {
          const latest = await scriptSnapshot(store.db)
          if (valid()) {
            if (latest.generation !== base.generation || latest.revision !== base.revision) say(changed)
            else if (safeScript(result.body, current())) show(result)
            else say('台本にキーが含まれていないか確認してください。')
          }
        }
      } catch {
        if (valid()) say('操作できませんでした。接続設定と端末の空き容量を確認してください。')
      } finally {
        pending.current = undefined
        load(false)
      }
      return null
    })
  return (
    <div ref={anchor}>
      <ion-list inset={true}>
        <ion-list-header>台本転送</ion-list-header>
        <Hint>接続先　{origin ?? 'この版では利用できません'}。端末の台本は送信しません。</Hint>
        {service ? (
          <ion-item button={true} disabled={disabled} data-testid="script-key-remove" onClick={act('forget')}>
            専用キーを削除
          </ion-item>
        ) : (
          <>
            <ion-item>
              <ion-input
                type="password"
                autocomplete="off"
                label="台本転送専用キー"
                labelPlacement="stacked"
                disabled={disabled}
                value={key}
                data-testid="script-key"
                onionInput={(e: Event) => edit(evValue(e))}
              />
            </ion-item>
            <ion-item
              button={true}
              disabled={disabled || !key.trim()}
              data-testid="script-key-save"
              onClick={act('save')}
            >
              専用キーを保存
            </ion-item>
          </>
        )}
        {service && !ready && <Hint>接続先が変わりました。以前のキーを削除してください。</Hint>}
        {ready && (
          <ion-item button={true} disabled={disabled} data-testid="script-fetch" onClick={act('fetch')}>
            サーバーの台本を取得
          </ion-item>
        )}
        {loading && (
          <ion-item button={true} onClick={() => pending.current?.abort()}>
            通信を中止
          </ion-item>
        )}
        {ready && preview && (
          <>
            <ion-list-header>取得した台本（{Array.from(preview.body).length}文字）</ion-list-header>
            <div
              class="ion-padding"
              data-testid="script-preview"
              style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '35vh', overflowY: 'auto' }}
            >
              {preview.body}
            </div>
            <ion-item button={true} disabled={disabled} data-testid="script-apply" onClick={act('apply')}>
              編集欄に取り込む
            </ion-item>
            <ion-item
              button={true}
              disabled={disabled}
              data-testid="script-remote-delete"
              onClick={act('delete')}
              color="danger"
            >
              サーバーの台本を削除
            </ion-item>
          </>
        )}
      </ion-list>
      {message && <Hint>{message}</Hint>}
    </div>
  )
}
