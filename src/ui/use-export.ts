import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Settings } from '../config'
import { useEnv } from './env'
export function useExport(settings: Settings, close: () => void, open: () => void) {
  const { store, nav, stackTab, controller } = useEnv()
  const [life] = useState(() => new AbortController())
  const signal = life.signal
  const anchor = useRef<HTMLDivElement>(null)
  const active = () =>
    !signal.aborted &&
    !document.hidden &&
    store.active() &&
    store.get().settings === settings &&
    nav.current() === stackTab &&
    !controller.playbackSignal?.aborted
  function lock() {
    life.abort()
    close()
  }
  useLayoutEffect(() => {
    const page = anchor.current?.closest('.ion-page')
    const host = controller.playbackSignal
    const off = nav.subscribe(lock)
    host?.addEventListener('abort', lock)
    page?.addEventListener('ionViewWillLeave', lock)
    window.addEventListener('pagehide', lock)
    document.addEventListener('visibilitychange', lock)
    if (!active()) lock()
    else open()
    return () => {
      life.abort()
      off()
      host?.removeEventListener('abort', lock)
      page?.removeEventListener('ionViewWillLeave', lock)
      window.removeEventListener('pagehide', lock)
      document.removeEventListener('visibilitychange', lock)
    }
  }, [life])
  return { active, signal, lock, anchor }
}
