// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { captureTabAudio } from '../browser-extension/tab-audio'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function setup() {
  const source = vi.fn(() => ({ connect: vi.fn((target: AudioNode) => target) }))
  const close = vi.fn(async () => {})
  const stop = vi.fn()
  const track = Object.assign(new EventTarget(), { stop, readyState: 'live' })
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] }
  const getUserMedia = vi.fn(async () => stream)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  const getMediaStreamId = vi.fn(async () => 'id')
  vi.stubGlobal('chrome', { runtime: { getURL: (s: string) => s }, tabCapture: { getMediaStreamId } })
  const contexts: EventTarget[] = []
  vi.stubGlobal(
    'AudioContext',
    class extends EventTarget {
      state = 'running'
      sampleRate: number
      constructor(opts?: AudioContextOptions) {
        super()
        this.sampleRate = opts?.sampleRate ?? 48000
        contexts.push(this)
      }
      close = close
      createMediaStreamSource = source
      audioWorklet = { addModule: vi.fn(async () => {}) }
      async resume() {}
    },
  )
  const port = { onmessage: null as null | ((e: { data: unknown }) => void), close: vi.fn(), postMessage: vi.fn() }
  const disconnect = vi.fn()
  vi.stubGlobal(
    'AudioWorkletNode',
    class extends EventTarget {
      port = port
      disconnect = disconnect
      connect = vi.fn()
    },
  )
  const submit = vi.fn(() => true),
    ready = vi.fn(),
    fail = vi.fn()
  const control = new AbortController()
  const start = () => captureTabAudio(123, control.signal, () => true, submit, ready, fail)
  const event = { data: { offset: 0, pcm: new ArrayBuffer(1280) } }
  return {
    control,
    source,
    stop,
    close,
    track,
    stream,
    getUserMedia,
    getMediaStreamId,
    start,
    submit,
    ready,
    fail,
    port,
    disconnect,
    event,
  }
}

it.each(['refuse', 'permission', 'empty'])('never falls back to microphone on %s', async (kind) => {
  const s = setup()
  if (kind === 'permission') s.getMediaStreamId.mockRejectedValueOnce(new Error())
  else if (kind === 'empty') s.getMediaStreamId.mockResolvedValueOnce('')
  else s.getUserMedia.mockRejectedValueOnce(new Error())
  s.start()
  await vi.waitFor(() => expect(s.fail).toHaveBeenCalledOnce())
  expect(s.getMediaStreamId).toHaveBeenCalledWith({ targetTabId: 123 })
  if (kind === 'refuse') {
    expect(s.getUserMedia).toHaveBeenCalledOnce()
    expect(s.getUserMedia).toHaveBeenCalledWith({
      video: false,
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: 'id' } },
    })
  } else expect(s.getUserMedia).not.toHaveBeenCalled()
  expect(s.submit).not.toHaveBeenCalled()
  expect(s.close).toHaveBeenCalledTimes(2)
})
it('stops late capture without wiring up a source', async () => {
  const s = setup()
  let release!: () => void
  s.getUserMedia.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve(s.stream)
      }),
  )
  s.start()
  await vi.waitFor(() => expect(s.getUserMedia).toHaveBeenCalledOnce())
  s.control.abort()
  release()
  await vi.waitFor(() => expect(s.stop).toHaveBeenCalledOnce())
  expect(s.source).not.toHaveBeenCalled()
  expect(s.close).toHaveBeenCalledTimes(2)
  expect(s.fail).not.toHaveBeenCalled()
})
it.each(['ended', 'cancel', 'rejected', 'malformed'])(
  'stops processing on %s and discards late frames',
  async (kind) => {
    const s = setup()
    s.start()
    await vi.waitFor(() => expect(s.port.onmessage).toBeTypeOf('function'))
    const post = s.port.onmessage!
    post(s.event)
    expect(s.ready).toHaveBeenCalledOnce()
    expect(s.port.postMessage).toHaveBeenCalledOnce()
    if (kind === 'ended') s.track.dispatchEvent(new Event('ended'))
    if (kind === 'cancel') s.control.abort()
    if (kind === 'rejected') {
      s.submit.mockReturnValue(false)
      post(s.event)
    }
    if (kind === 'malformed') post({ data: {} })
    s.control.abort()
    post(s.event)
    expect(s.submit).toHaveBeenCalledTimes(kind === 'rejected' ? 2 : 1)
    expect(s.fail).toHaveBeenCalledTimes(kind === 'cancel' ? 0 : 1)
    expect(s.port.close).toHaveBeenCalledOnce()
    expect(s.disconnect).toHaveBeenCalledOnce()
    expect(s.stop).toHaveBeenCalledOnce()
    expect(s.close).toHaveBeenCalledTimes(2)
  },
)
it.each(['startup', 'event', 'frame'])('rejects muted input at %s', async (kind) => {
  const s = setup()
  if (kind === 'startup') Object.assign(s.track, { muted: true })
  s.start()
  await vi.waitFor(() => expect(s.fail.mock.calls.length || s.port.onmessage).toBeTruthy())
  if (kind === 'event') s.track.dispatchEvent(new Event('mute'))
  if (kind === 'frame') {
    Object.assign(s.track, { muted: true })
    s.port.onmessage!(s.event)
  }
  expect(s.submit).not.toHaveBeenCalled()
  expect(s.fail).toHaveBeenCalledOnce()
  expect(s.stop).toHaveBeenCalledOnce()
})
