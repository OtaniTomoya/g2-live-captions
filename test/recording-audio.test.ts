import { AudioSample, AudioSampleSource, BufferTarget, Output, WavOutputFormat } from 'mediabunny'
import { expect, it, vi } from 'vitest'
import { convertRecording } from '../src/audio/recording'
import { editRecordEndpoint, newSttRecord, parseSettings, putRecord } from '../src/config'
import { recordingBase, recordingLanguage, recordingText, transcribeRecording } from '../src/recording'

async function wav(channels = 2) {
  const target = new BufferTarget()
  const output = new Output({ format: new WavOutputFormat(), target })
  const source = new AudioSampleSource({ codec: 'pcm-s16' })
  output.addAudioTrack(source)
  output.setMetadataTags({ title: 'private-source' })
  await output.start()
  const frame = new AudioSample({
    format: 's16',
    sampleRate: 48000,
    numberOfChannels: channels,
    timestamp: 0,
    data: new Int16Array(48000 * channels).fill(200),
  })
  await source.add(frame)
  frame.close()
  await output.finalize()
  return new Blob([target.buffer!])
}
it('converts actual stereo WAV and strips tags before upload', async () => {
  const file = await wav()
  expect(new TextDecoder().decode(await file.arrayBuffer())).toContain('private-source')
  const out = await convertRecording(file)
  expect(out.seconds).toBe(1)
  expect(out.wav.byteLength).toBe(32044)
  expect(new TextDecoder().decode(out.wav)).not.toContain('private-source')
  const view = new DataView(out.wav)
  expect(view.getUint16(22, true)).toBe(1)
  expect(view.getUint32(24, true)).toBe(16000)
  expect(view.getUint16(34, true)).toBe(16)
  expect(view.getInt16(1024, true)).toBeCloseTo(200, -1)
})
it('rejects malformed, oversized and multichannel files', async () => {
  const big = new Blob(['x'])
  Object.defineProperty(big, 'size', { value: 64 * 1024 * 1024 + 1 })
  for (const file of [new Blob(), new Blob(['not a recording']), big, await wav(3)])
    await expect(convertRecording(file)).rejects.toThrow()
})
const record = editRecordEndpoint(newSttRecord('deepgram', 'recording'), recordingBase, 'synthetic-key')
const s = putRecord(parseSettings(''), 'stt', record)
const audio = { wav: new ArrayBuffer(64), seconds: 1 }
const response = (transcript: string) => ({ results: { channels: [{ alternatives: [{ transcript }] }] } })
it('rejects unbound, WSS and nonstandard targets, invalid or key-like language', () => {
  expect(recordingLanguage(record, s)).toBe('ja')
  for (const r of [
    { ...record, presetId: 'soniox' },
    editRecordEndpoint(record, recordingBase + '/other', 'synthetic'),
    editRecordEndpoint(record, 'wss://api.deepgram.com/v1', 'synthetic'),
    { ...record, endpoint: { ...record.endpoint, keyOrigin: 'wss://api.deepgram.com' } },
  ])
    expect(recordingLanguage(r, s)).toBeNull()
  for (const pinnedLanguage of ['bad?x', 'synthetic-key'])
    expect(recordingLanguage({ ...record, languageMode: 'pinned', pinnedLanguage }, s)).toBeNull()
})
it('handles long lines without truncation and rejects missing text', () => {
  const body = '日本語。'.repeat(1000) + '🙂'.repeat(1001)
  const text = recordingText(response(body))
  expect(text.split('\n').every((line) => line.length <= 2000)).toBe(true)
  expect(text.replaceAll('\n', '')).toEqual(body)
  for (const value of [null, response(' '), response('あ'.repeat(200001))]) expect(() => recordingText(value)).toThrow()
})
it.each([200, 401, 429, 503, 0])('sends one guarded SDK request and limits responses %i', async (status) => {
  const mock = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () =>
      Response.json(status ? response('本文') : response('x'.repeat(8 * 1024 * 1024)), { status: status || 200 }),
    )
  try {
    const out = transcribeRecording(audio, record, s, new AbortController().signal, () => true)
    if (status === 200) expect(await out).toBe('本文')
    else await expect(out).rejects.toThrow()
    expect(mock).toHaveBeenCalledOnce()
    const req = mock.mock.calls[0]![0] as Request
    expect(req).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' })
    const u = new URL(req.url)
    expect(u.origin + u.pathname).toBe(recordingBase + '/listen')
    expect(Object.fromEntries(u.searchParams)).toEqual({
      language: 'ja',
      model: 'nova-3',
      smart_format: 'true',
      mip_opt_out: 'true',
    })
    expect(req.headers.get('authorization')).toBe('Token ' + record.endpoint.apiKey)
    expect(req.headers.get('content-type')).toBe('audio/wav')
    expect(await req.arrayBuffer()).toEqual(audio.wav)
  } finally {
    mock.mockRestore()
  }
})
it('checks cancellation and stale settings again immediately before fetch', async () => {
  const mock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error())
  try {
    let calls = 0
    await expect(
      transcribeRecording(audio, record, s, new AbortController().signal, () => ++calls === 1),
    ).rejects.toThrow()
    expect(calls).toBeGreaterThan(1)
    await expect(transcribeRecording(audio, record, s, AbortSignal.abort(), () => true)).rejects.toThrow()
    expect(mock).not.toHaveBeenCalled()
  } finally {
    mock.mockRestore()
  }
})
