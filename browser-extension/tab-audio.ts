import { z } from 'zod'

const chunk = z.strictObject({
  offset: z.int().nonnegative(),
  pcm: z.instanceof(ArrayBuffer).refine((p) => p.byteLength === 1280),
})
export function captureTabAudio(
  tabId: number,
  signal: AbortSignal,
  valid: () => boolean,
  submit: (pcm: ArrayBuffer, offset: number) => boolean,
  ready: () => void,
  fail: () => void,
) {
  let playback: AudioContext | undefined,
    speech: AudioContext | undefined,
    worklet: AudioWorkletNode | undefined,
    stream: MediaStream | undefined
  const lifetime = new AbortController()
  const opts = { signal: lifetime.signal }
  let until = performance.now() + 10000
  let timer: ReturnType<typeof setTimeout> | undefined
  function stop() {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    if (worklet) {
      worklet.port.onmessage = null
      worklet.port.close()
      worklet.disconnect()
    }
    for (const track of stream?.getTracks() ?? []) track.stop()
    for (const context of [playback, speech]) if (context) void context.close().catch(() => {})
  }
  function failed() {
    if (lifetime.signal.aborted) return
    stop()
    fail()
  }
  function current() {
    if (!lifetime.signal.aborted && !signal.aborted && performance.now() < until && !document.hidden && valid())
      return true
    failed()
    return false
  }
  function check() {
    if (current()) timer = setTimeout(check, Math.max(1, until - performance.now()))
  }
  async function start() {
    if (!current()) return
    playback = new AudioContext()
    speech = new AudioContext({ sampleRate: 16000 })
    if (speech.sampleRate !== 16000) throw Error()
    const [, , , id] = await Promise.all([
      playback.resume(),
      speech.resume(),
      speech.audioWorklet.addModule(chrome.runtime.getURL('tab-pcm.js')),
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }),
    ])
    if (!current() || !id) throw Error()
    const audio = { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: id } }
    const result = await navigator.mediaDevices.getUserMedia({ video: false, audio: audio as MediaTrackConstraints })
    if (lifetime.signal.aborted) {
      for (const track of result.getTracks()) track.stop()
      return
    }
    stream = result
    const [track] = stream.getAudioTracks()
    if (!current() || !track || track.muted || track.readyState !== 'live' || stream.getTracks().length !== 1)
      throw Error()
    track.addEventListener('mute', failed, opts)
    track.addEventListener('ended', failed, opts)
    for (const context of [playback, speech]) {
      if (context.state !== 'running') throw Error()
      context.addEventListener(
        'statechange',
        () => {
          if (context.state !== 'running') failed()
        },
        opts,
      )
    }
    playback.createMediaStreamSource(stream).connect(playback.destination)
    const tap = new AudioWorkletNode(speech, 'tab-pcm', { channelCountMode: 'explicit', channelCount: 1 })
    worklet = tap
    tap.addEventListener('processorerror', failed, opts)
    tap.port.onmessageerror = failed
    let started = false
    tap.port.onmessage = (e) => {
      try {
        const { pcm, offset } = chunk.parse(e.data)
        if (
          !current() ||
          track.muted ||
          track.readyState !== 'live' ||
          playback?.state !== 'running' ||
          speech?.state !== 'running' ||
          !submit(pcm, offset)
        )
          return failed()
        if (!started) {
          started = true
          ready()
        }
        if (current()) {
          until = performance.now() + 2000
          tap.port.postMessage(true)
        }
      } catch {
        failed()
      }
    }
    speech.createMediaStreamSource(stream).connect(tap).connect(speech.destination)
    until = performance.now() + 2000
    clearTimeout(timer)
    check()
  }
  if (signal.aborted) return
  signal.addEventListener('abort', stop, { once: true })
  check()
  void start().catch(failed)
}
