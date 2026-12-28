import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { containsStoredKey } from '../config'
import { unsafeTranscript } from '../glasses/text'
import type { SlideViewer } from '../lifecycle/slide-reader'
import { slideSocketUrl } from '../providers'
import { joinSlides, type SlideSession, type SlideView } from '../slide-session'
import { evValue, Hint, Page } from './common'
import { useData, useEnv } from './env'
import { fmtClock } from './format'
import { pageGuard } from './merged'

type Attempt = { busy: boolean; stop: (detached?: boolean) => void; session?: SlideSession; viewer?: SlideViewer }
const lost = '接続できませんでした。PCで新しい番号を発行してください。'
const unknown = '操作結果は不明です。PCで位置を確認してから接続し直してください。'
export function SlidesPage() {
  const env = useEnv()
  const { controller, store } = env
  const { settings } = useData()
  const url = controller.demo ? undefined : slideSocketUrl()
  const [code, edit] = useState('')
  const [notice, say] = useState('')
  const [view, show] = useState<SlideView>()
  const [clock, tick] = useState('')
  const [active, setActive] = useState(false)
  const [reading, read] = useState(false)
  const attempt = useRef<Attempt | null>(null)
  const failing = useRef<SlideViewer | null>(null)
  const anchor = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!code) return
    const signal = controller.playbackSignal
    const reset = () => edit('')
    if (!signal || signal.aborted || settings.privateMode) {
      reset()
      return
    }
    signal.addEventListener('abort', reset)
    return () => signal.removeEventListener('abort', reset)
  }, [code, settings])
  useLayoutEffect(() => {
    const clear = () => {
      attempt.current?.stop()
      failing.current?.close()
      failing.current = null
      edit('')
    }
    const hide = () => {
      if (document.hidden) clear()
    }
    const page = anchor.current?.closest('.ion-page')
    const off = env.nav.subscribe(() => {
      if (env.nav.current() !== env.stackTab) clear()
    })
    page?.addEventListener('ionViewWillLeave', clear)
    window.addEventListener('pagehide', clear)
    document.addEventListener('visibilitychange', hide)
    return () => {
      off()
      page?.removeEventListener('ionViewWillLeave', clear)
      window.removeEventListener('pagehide', clear)
      document.removeEventListener('visibilitychange', hide)
      clear()
    }
  }, [])
  useLayoutEffect(() => {
    if (!view) return
    const draw = () => tick(fmtClock(performance.now() - view.started))
    draw()
    const timer = setInterval(draw, 1000)
    return () => clearInterval(timer)
  }, [view?.started])
  function start() {
    const signal = controller.playbackSignal
    if (
      !url ||
      url !== slideSocketUrl() ||
      !anchor.current ||
      attempt.current ||
      settings.privateMode ||
      !/^\d{8}$/.test(code) ||
      containsStoredKey(code, settings) ||
      !signal ||
      signal.aborted
    ) {
      edit('')
      return say('接続できません。設定と8桁の番号を確認してください。')
    }
    const guard = pageGuard(anchor.current, env)
    const current = () =>
      guard.valid() &&
      !signal.aborted &&
      controller.playbackSignal === signal &&
      store.get().settings === settings &&
      slideSocketUrl() === url
    if (!current()) {
      guard.close()
      edit('')
      return say(lost)
    }
    failing.current?.close()
    failing.current = null
    const a: Attempt = { stop, busy: false }
    attempt.current = a
    const alive = () => attempt.current === a && current()
    const off = store.subscribe(() => {
      if (!alive()) stop()
    })
    const abort = () => stop()
    function stop(detached = false, error = '') {
      if (attempt.current !== a) return
      attempt.current = null
      off()
      guard.close()
      signal?.removeEventListener('abort', abort)
      guard.signal.removeEventListener('abort', abort)
      a.session?.close()
      if (!detached) {
        if (error && a.viewer && current()) {
          failing.current = a.viewer
          a.viewer.failed(a.busy || error === unknown)
        } else a.viewer?.close()
      }
      show(undefined)
      setActive(false)
      read(false)
      say(a.busy ? unknown : error)
    }
    signal.addEventListener('abort', abort)
    guard.signal.addEventListener('abort', abort)
    setActive(true)
    say('PCに接続しています。')
    edit('')
    try {
      const ws = new WebSocket(url)
      a.session = joinSlides(
        ws,
        code,
        () => alive() && ws.url === url,
        (state) => {
          if (attempt.current !== a) return
          if (state.kind === 'ended') return stop(false, state.uncertain ? unknown : lost)
          if (state.kind === 'verify') {
            if (containsStoredKey(state.compare, settings)) return stop(false, lost)
            return say('照合番号　' + state.compare + '　PCと一致する場合だけPCで承認してください。')
          }
          if (state.kind === 'waiting') return say('PCで承認されました。最初のスライドを待っています。')
          if (unsafeTranscript(state.view.slide.notes, settings))
            return stop(false, 'ノートに非表示の情報が含まれるため接続を終了しました。')
          a.busy = state.view.busy
          say('')
          show(state.view)
          a.viewer?.update(state.view)
        },
      )
    } catch {
      stop(false, lost)
    }
  }
  function attach() {
    const a = attempt.current
    if (!a?.session || !view || a.viewer) return
    const viewer = controller.openSlides?.(view, a.session.move, () => a.stop(true))
    if (!viewer) return say('グラスを待機画面に戻してからお試しください。')
    a.viewer = viewer
    read(true)
    say('')
  }
  const slide = view?.slide
  return (
    <Page title="スライド操作" back>
      <div ref={anchor}>
        <ion-list inset={true}>
          <ion-list-header>発表用PCと接続</ion-list-header>
          <Hint>
            専用中継　{url ? new URL(url).host : '利用できません'}
            。接続中は現在のノートとページ、操作を中継します。端末には保存しません。通信料がかかる場合があります。
          </Hint>
          {settings.privateMode ? (
            <Hint>プライベートモード中は利用できません。</Hint>
          ) : (
            !active && (
              <>
                <ion-item>
                  <ion-input
                    data-testid="slides-code"
                    label="PCに表示された8桁"
                    labelPlacement="stacked"
                    type="password"
                    inputmode="numeric"
                    autocomplete="off"
                    value={code}
                    onionInput={(e: Event) => edit(evValue(e))}
                  />
                </ion-item>
                <ion-item
                  button={true}
                  data-testid="slides-connect"
                  disabled={!url || !/^\d{8}$/.test(code)}
                  onClick={start}
                >
                  接続する
                </ion-item>
              </>
            )
          )}
          {notice && <Hint>{notice}</Hint>}
          {active && (
            <ion-item button={true} data-testid="slides-end" onClick={() => attempt.current?.stop()}>
              接続を終了
            </ion-item>
          )}
        </ion-list>
        {view && slide && (
          <ion-list inset={true}>
            <ion-list-header>
              {slide.page} / {slide.total}　経過 {clock}
            </ion-list-header>
            <ion-item key={slide.page}>
              <ion-label
                class="ion-text-wrap"
                style={{ maxHeight: '35vh', overflowY: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
              >
                {slide.notes || 'ノートなし'}
              </ion-label>
            </ion-item>
            {view.busy && <Hint>PCの表示を確認しています。</Hint>}
            {([-1, 1] as const).map((delta) => (
              <ion-item
                key={delta}
                button={true}
                data-testid={delta === 1 ? 'slides-next' : 'slides-prev'}
                disabled={view.busy || slide.page + delta < 1 || slide.page + delta > slide.total}
                onClick={() => attempt.current?.session?.move(delta, slide.revision)}
              >
                {delta === 1 ? '次のスライド' : '前のスライド'}
              </ion-item>
            ))}
            {!reading && (
              <ion-item button={true} data-testid="slides-lens" onClick={attach}>
                グラスに表示
              </ion-item>
            )}
            <Hint>
              リングの上下で前後のスライドに移動します。タップで次のノートページ、ダブルタップで前のページ、長押しで接続を終了します。
            </Hint>
          </ion-list>
        )}
      </div>
    </Page>
  )
}
