import { NoInputWatchdog, PcmQueue } from '../audio/input'
import type { AudioSink } from '../browser-audio'
import { SttSession } from './session'
import { TabClock } from './tab-clock'
import type { SttEngine, SttEvent } from './types'

type Options = {
  create: (emit: (e: SttEvent) => void) => SttEngine
  epochs: () => { translation: number; search: number } | undefined
  event: (e: SttEvent) => void
  gap: (at: number) => void
  loss: () => void
  ended: (uncertain: boolean) => void
}

export function tabIntake(options: Options) {
  const timeline = new TabClock()
  const pending = new PcmQueue()
  const watchdog = new NoInputWatchdog(stop, 3000, () => performance.now())
  let signal: AbortSignal | undefined
  let stopped = false
  let live: SttEngine | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let until = Infinity
  let listening = false
  let lost = false
  let dropped = 0
  let lastFrame = 0
  let origin: number | undefined
  const speech = new SttSession((e) => {
    if (stopped) return
    if (performance.now() >= until || !options.epochs()) return stop()
    check()
    if (stopped) return
    if (e.type === 'status' && e.status.kind === 'listening') {
      listening = true
      if (live) started()
    }
    options.event(e.type === 'partial' || e.type === 'final' ? { ...e, speaker: 'other' } : e)
    if (e.type === 'status' && (e.status.kind === 'error' || e.status.kind === 'gaveUp')) stop()
  })
  function started() {
    until = Infinity
    clearTimeout(deadline)
  }
  function stop() {
    if (stopped) return
    stopped = true
    signal?.removeEventListener('abort', stop)
    clearTimeout(deadline)
    pending.clear()
    watchdog.stop()
    void speech.stop().catch(() => {})
    options.ended(!!signal)
  }
  function check(gap = 0) {
    if (stopped) return
    const total = pending.dropped + (speech.current?.droppedFrames ?? 0)
    if (!gap && total === dropped) return
    dropped = total
    options.gap(lastFrame)
    if (!stopped && !lost) {
      lost = true
      options.loss()
    }
  }
  async function start() {
    const engine = await speech.start((emit) => {
      if (stopped || !options.epochs()) throw Error()
      return options.create(emit)
    })
    if (stopped || !engine || performance.now() >= until || !options.epochs()) return stop()
    if (listening) started()
    live = engine
    for (const frame of pending.drain()) {
      if (stopped || !options.epochs()) return stop()
      live.push(frame)
    }
    check()
  }
  const audio: AudioSink = async (pcm, offset, gap, source) => {
    try {
      if (stopped) return false
      const epochs = options.epochs()
      if (!epochs || source.aborted || (signal && signal !== source)) throw Error()
      const tick = performance.now()
      if (tick >= until) throw Error()
      origin ??= Date.now() - tick
      const frame = timeline.frame(pcm, offset, Math.round(origin + tick), epochs.translation, epochs.search)
      if (!signal) {
        signal = source
        signal.addEventListener('abort', stop, { once: true })
        watchdog.start()
        until = tick + 30000
        deadline = setTimeout(stop, 30000)
        void start().catch(stop)
      }
      lastFrame = frame.at
      watchdog.frame()
      check(gap)
      if (stopped) return false
      if (live) live.push(frame)
      else pending.push(frame)
      check()
      return !stopped
    } catch {
      stop()
      return false
    }
  }
  return { audio, stop }
}
