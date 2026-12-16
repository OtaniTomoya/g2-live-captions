import { liveQuery } from 'dexie'
import { useLayoutEffect, useState } from 'preact/hooks'
import { type AppDB, participantName } from '../db'
import { configurePlaces, consent, editPlace, type Place } from '../place'
import { evChecked, evValue, Hint, WarnCard } from './common'
import { useEnv } from './env'

function usePlaceData<T>(read: (db: AppDB) => Promise<T>, key: string) {
  const { db } = useEnv().store
  const [result, set] = useState<{ value: T } | 'failed'>()
  const [retry, refresh] = useState(0)
  useLayoutEffect(() => {
    const sub = liveQuery(() => read(db)).subscribe({ next: (value) => set({ value }), error: () => set('failed') })
    return () => sub.unsubscribe()
  }, [db, key, retry])
  return { result, reload: () => refresh((n) => n + 1) }
}
function Failed({ reload }: { reload: () => void }) {
  return (
    <ion-item>
      <ion-label class="ion-text-wrap">場所の情報を読み込めませんでした。</ion-label>
      <ion-button slot="end" onClick={reload}>
        再試行
      </ion-button>
    </ion-item>
  )
}

export function PlaceSettings() {
  const { store, overlays } = useEnv()
  const { result, reload } = usePlaceData(async (db) => !!(await consent(db)), 'settings')
  const [busy, setBusy] = useState(false)
  if (!result) return null
  const enabled = result === 'failed' || result.value
  async function change(action: 'enable' | 'disable' | 'clear') {
    if (busy) return
    setBusy(true)
    try {
      const clear = action === 'clear'
      const stop = clear && result === 'failed'
      if (
        action !== 'disable' &&
        !(await overlays.confirm(
          clear
            ? {
                header: 'すべての会話の場所を削除しますか',
                message: stop
                  ? '設定を確認できないため、自動記録をオフにして、入力した場所も含めてすべて削除します。会話は残ります。元に戻せません。'
                  : '入力した場所も削除します。会話と自動記録の設定は残ります。元に戻せません。',
                confirm: stop ? 'オフにして場所を削除' : '場所を削除',
                destructive: true,
              }
            : {
                header: '会話の場所を記録しますか',
                message:
                  '保存する会話でマイクが初めて使えるようになったときに、スマホの位置を一度取得します。グラスからの開始も対象です。端末の位置情報の許可が必要です。',
                confirm: '記録する',
              },
        ))
      )
        return
      await configurePlaces(store.db, stop ? 'clearAndStop' : action, () => store.active())
      if (result === 'failed') reload()
      if (store.active())
        overlays.toast(
          clear
            ? stop
              ? '自動記録をオフにし、会話の場所を削除しました。'
              : '会話の場所を削除しました。'
            : action === 'enable'
              ? '次に保存する会話から場所を記録します。'
              : '場所の自動記録を停止しました。',
        )
    } catch {
      if (store.active()) reload()
      if (store.active()) overlays.toast('場所の変更を保存できませんでした。設定を確認してください。', 'danger')
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      {result === 'failed' && <Failed reload={reload} />}
      <ion-list inset={true}>
        <ion-item>
          {result === 'failed' ? (
            <>
              <ion-label class="ion-text-wrap">
                会話の場所を自動記録<p>状態不明</p>
              </ion-label>
              <ion-button data-testid="place-stop" slot="end" disabled={busy} onClick={() => change('disable')}>
                オフにする
              </ion-button>
            </>
          ) : (
            <ion-toggle
              data-testid="place-switch"
              checked={enabled}
              disabled={busy}
              onionChange={(e: Event) => {
                const value = evChecked(e)
                ;(e.currentTarget as HTMLIonToggleElement).checked = enabled
                if (value !== enabled) void change(value ? 'enable' : 'disable')
              }}
            >
              会話の場所を自動記録
            </ion-toggle>
          )}
        </ion-item>
        <ion-item button={true} disabled={busy} data-testid="clear-places" onClick={() => change('clear')}>
          <ion-label color="danger">すべての会話の場所を削除</ion-label>
        </ion-item>
      </ion-list>
      <Hint>
        保存する会話でマイクが初めて使えるようになったときに一度だけ取得します。マイクの再試行で成功した場合も対象です。取得中に一時停止や終了をすると記録されません。緯度・経度は0.1度単位（緯度で約11km）に丸めます。場所はこの端末だけに残り、AI送信や書き出しには含めません。オフにしても記録済みの場所は残ります。会話を削除すると場所も消えます。
      </Hint>
    </>
  )
}

export function SessionPlace({ id }: { id: string }) {
  const { store, overlays } = useEnv()
  const { result, reload } = usePlaceData((db) => db.places.get(id), id)
  const [draft, set] = useState<{ before: Place | undefined; text: string }>()
  const [busy, save] = useState(false)
  useLayoutEffect(() => {
    if (draft?.before && result && result !== 'failed' && !result.value) set(undefined)
  }, [result, draft])
  if (!result) return null
  if (result === 'failed') return <Failed reload={reload} />
  const place = result.value
  if (!draft)
    return (
      <ion-item
        button={true}
        detail={true}
        data-testid="place-edit"
        onClick={() => set({ before: place, text: place?.kind === 'label' ? place.label : '' })}
      >
        <ion-label class="ion-text-wrap">
          場所
          <p>
            {place?.kind === 'area'
              ? `おおよその緯度 ${place.latitude.toFixed(1)}°、経度 ${place.longitude.toFixed(1)}°`
              : place?.kind === 'label'
                ? place.label
                : place?.kind === 'unavailable'
                  ? '取得できませんでした。位置情報の許可を確認するか、場所を入力してください。'
                  : '場所を入力'}
          </p>
        </ion-label>
      </ion-item>
    )
  const stale = draft.before?.version !== place?.version
  const valid = participantName.safeParse(draft.text).success
  async function apply(text: string) {
    if (!draft || busy || stale) return
    save(true)
    try {
      if (!(await editPlace(store.db, id, draft.before?.version, text, () => store.active())))
        throw new Error('changed')
      set(undefined)
    } catch {
      if (store.active()) overlays.toast('場所を保存できませんでした。会話を開き直してください。', 'danger')
    } finally {
      save(false)
    }
  }
  return (
    <>
      <ion-item>
        <ion-input
          label="場所（端末内のみ）"
          labelPlacement="stacked"
          autocomplete="off"
          placeholder="場所を入力"
          value={draft.text}
          disabled={busy}
          data-testid="place-label"
          onionInput={(e: Event) => set({ ...draft, text: evValue(e) })}
        />
      </ion-item>
      {stale ? (
        <WarnCard>場所が変わりました。キャンセルして開き直してください。</WarnCard>
      ) : draft.text && !valid ? (
        <WarnCard>場所は改行を含めず、目に見える文字で80文字以内にしてください。</WarnCard>
      ) : null}
      {place?.kind === 'area' && <Hint>保存すると、おおよその位置を入力した場所に置き換えます。</Hint>}
      <ion-item>
        {place && (
          <ion-button
            color="danger"
            fill="clear"
            disabled={busy || stale}
            data-testid="place-remove"
            onClick={() => apply('')}
          >
            削除
          </ion-button>
        )}
        <ion-button slot="end" fill="clear" disabled={busy} onClick={() => set(undefined)}>
          キャンセル
        </ion-button>
        <ion-button
          slot="end"
          disabled={!valid || busy || stale}
          data-testid="place-save"
          onClick={() => apply(draft.text)}
        >
          保存
        </ion-button>
      </ion-item>
    </>
  )
}
