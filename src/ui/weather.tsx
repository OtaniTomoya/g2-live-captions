import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { findCities, type Region, validPlace } from '../weather'
import { evChecked, evValue, Hint, Page } from './common'
import { useData, useEnv } from './env'

export function WeatherPage() {
  const { nav, overlays, store, controller } = useEnv()
  const { settings: s } = useData()
  const saved = s.weather
  const [input, setInput] = useState('')
  const [cities, setCities] = useState<Awaited<ReturnType<typeof findCities>>>([])
  const [message, say] = useState('')
  const [busy, setBusy] = useState(false)
  const [writing, setWriting] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const active = useRef(false)
  const token = useRef(0)
  const lock = useRef(false)
  function cancel() {
    token.current++
    pending.current?.abort()
    pending.current = null
    setBusy(false)
    setCities([])
    say('')
  }
  useLayoutEffect(() => {
    active.current = true
    const tab = nav.current()
    const off = nav.subscribe(() => {
      if (nav.current() !== tab) cancel()
    })
    window.addEventListener('pagehide', cancel)
    return () => {
      active.current = false
      off()
      window.removeEventListener('pagehide', cancel)
      pending.current?.abort()
    }
  }, [])
  useLayoutEffect(() => {
    cancel()
    setInput('')
  }, [s.privateMode, saved])
  const term = input.trim()
  async function search() {
    if (pending.current || lock.current || !store.active()) return
    cancel()
    const job = new AbortController()
    pending.current = job
    setBusy(true)
    try {
      const exit = controller.historySignal
      const signal = exit ? AbortSignal.any([job.signal, exit]) : job.signal
      const result = await findCities(term, store.get().settings, signal)
      if (signal.aborted || !store.active()) return
      setCities(result)
      say(
        result.length
          ? '表示する地域を選んでください。'
          : '見つかりません。正式名やローマ字を試してください（例：東京都、Tokyo）。',
      )
    } catch {
      if (!job.signal.aborted) say('地域を検索できませんでした。通信状態を確認して、時間をおいてお試しください。')
    } finally {
      if (pending.current === job) {
        pending.current = null
        setBusy(false)
      }
    }
  }
  async function save(next: Region | null, confirm = false) {
    if (lock.current || !store.active()) return
    lock.current = true
    setWriting(true)
    const ticket = token.current
    try {
      if (
        confirm &&
        next &&
        !(await overlays.confirm({
          header: next.label + 'の天気を表示しますか',
          message:
            '時計付きの一覧を表示中、地域の代表地点を約30分ごとにOpen-Meteoへ送ります。移動しても地域は変わりません。',
          confirm: '天気をオンにする',
        }))
      )
        return
      if (ticket !== token.current || !active.current) return
      cancel()
      const version = token.current
      await store.update((current) => {
        if (!active.current || current.weather !== saved || version !== token.current || (next && current.privateMode))
          throw new Error()
        return { ...current, weather: next }
      })
    } catch {
      say('保存できませんでした。現在の設定を確認してください。')
    } finally {
      lock.current = false
      setWriting(false)
    }
  }
  return (
    <Page title="待機画面の天気" back={true}>
      {(s.hub.style === 'modes' || s.hub.style === 'plain') && (
        <Hint>
          現在の待機画面では天気が表示されません。待機画面を「文字と時計」か「カードと時計」に変更してください。
        </Hint>
      )}
      <ion-list inset={true} data-weather="" data-testid="weather-page">
        <ion-item>
          <ion-label class="ion-text-wrap">{saved ? saved.label : '天気はオフです'}</ion-label>
        </ion-item>
        {saved && (
          <>
            <ion-item>
              <ion-toggle
                checked={saved.fahrenheit}
                disabled={writing || s.privateMode}
                data-testid="weather-unit"
                onionChange={(e: Event) => {
                  const fahrenheit = evChecked(e)
                  ;(e.target as HTMLIonToggleElement).checked = saved.fahrenheit
                  void save({ ...saved, fahrenheit })
                }}
              >
                華氏（°F）で表示
              </ion-toggle>
            </ion-item>
            <ion-item button={true} disabled={writing} data-testid="weather-off" onClick={() => void save(null)}>
              <ion-label color="danger">オフにして地域を削除</ion-label>
            </ion-item>
          </>
        )}
      </ion-list>
      <Hint>
        「文字と時計」「カードと時計」の一覧に、登録した地域の推定気温と天気を表示します。気温は整数に丸め、華氏は端末で換算します。*
        は推定時刻から30分を過ぎた値です。更新に失敗したときは前回の値に !
        が付きます。1時間を過ぎた値は表示しません。取得に失敗したら通信状態を確認してください。
      </Hint>
      <Hint>
        天気は{' '}
        <a href="https://open-meteo.com/" target="_blank" rel="noopener noreferrer">
          Open-Meteo
        </a>
        、地名は{' '}
        <a href="https://www.geonames.org/" target="_blank" rel="noopener noreferrer">
          GeoNames
        </a>{' '}
        のデータを使用しています（
        <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">
          CC BY 4.0
        </a>
        ）。
      </Hint>
      {s.privateMode ? (
        <Hint>プライベートモード中は地域の検索と天気の取得・表示を停止します。</Hint>
      ) : (
        <>
          <Hint>
            非商用の個人利用専用です。「地域を検索」で入力した地名を、天気をオンにすると地域の代表地点（緯度・経度を小数第2位に丸めた値）をOpen-Meteoに送ります。通信先にはIPアドレスと通信時刻も伝わります。GPSや会話の場所は使いません。
          </Hint>
          <ion-list inset={true}>
            <ion-item>
              <ion-input
                label="市区町村などの地名（2〜60文字）"
                labelPlacement="stacked"
                autocomplete="off"
                maxlength={60}
                disabled={writing}
                data-testid="weather-term"
                value={input}
                onionInput={(e: Event) => {
                  cancel()
                  setInput(evValue(e))
                }}
              />
            </ion-item>
            <ion-item
              button={true}
              disabled={writing || busy || !validPlace(term, s)}
              data-testid="weather-search"
              onClick={() => void search()}
            >
              <ion-label>{busy ? '検索中…' : '地域を検索'}</ion-label>
            </ion-item>
            {cities.map((city, i) => (
              <ion-item
                key={i}
                button={true}
                disabled={writing}
                data-testid="weather-city"
                onClick={() => void save({ ...city, consent: true, fahrenheit: saved?.fahrenheit ?? false }, true)}
              >
                <ion-label class="ion-text-wrap">
                  {city.label}
                  <p>
                    {city.latitude}°, {city.longitude}°
                  </p>
                </ion-label>
              </ion-item>
            ))}
          </ion-list>
          {term && !validPlace(term, s) && (
            <Hint>地名だけを2〜60文字で入力してください。番号やアドレスは使えません。</Hint>
          )}
        </>
      )}
      {message && <Hint>{message}</Hint>}
    </Page>
  )
}
