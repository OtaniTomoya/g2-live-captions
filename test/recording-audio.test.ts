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
  const text = recordingText(response(body), s)
  expect(text.split('\n').every((line) => line.length <= 2000)).toBe(true)
  expect(text.replaceAll('\n', '')).toEqual(body)
  for (const value of [null, response(' '), response('あ'.repeat(200001))])
    expect(() => recordingText(value, s)).toThrow()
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
it('rejects truncated WAV even if duration metadata agrees with the remaining samples', async () => {
  const file = await wav()
  await expect(convertRecording(file.slice(0, file.size - 96000))).rejects.toThrow()
})
it.each([192000, 192001, 7999, 8000])('validates input rate %i before resampling', async (rate) => {
  const raw = await (await wav()).arrayBuffer()
  const header = new DataView(raw)
  header.setUint32(24, rate, true)
  header.setUint32(28, rate * 4, true)
  const conversion = convertRecording(new Blob([raw]))
  if (rate === 192000 || rate === 8000) await expect(conversion).resolves.toBeTruthy()
  else await expect(conversion).rejects.toThrow()
})
it('rejects a potential key before wrapping the raw transcript', () => {
  expect(() => recordingText(response('あ'.repeat(1780) + 'A'.repeat(40)), s)).toThrow()
})
it('rejects forged data lengths even with the correct outer WAV size', async () => {
  const buffer = await (await wav()).arrayBuffer()
  const pos = new TextDecoder('latin1').decode(buffer).indexOf('data')
  expect(pos).toBeGreaterThan(0)
  const view = new DataView(buffer)
  view.setUint32(pos + 4, buffer.byteLength, true)
  await expect(convertRecording(new Blob([buffer]))).rejects.toThrow()
})
it.each(['ds64', 'duplicate-format', 'partial-frame'] as const)('refuses a conflicting WAV %s', async (why) => {
  const buffer = await (await wav()).arrayBuffer()
  const pos = new TextDecoder('latin1').decode(buffer).indexOf('data')
  expect(pos).toBeGreaterThan(0)
  const block = buffer.slice(12, 36)
  const v = new DataView(block)
  if (why === 'ds64') {
    v.setUint32(0, 0x64733634)
    v.setBigUint64(8, BigInt(buffer.byteLength + 16), true)
    v.setBigUint64(16, 96000n, true)
  }
  const insert = why === 'partial-frame' ? new ArrayBuffer(0) : block
  const length = buffer.byteLength + insert.byteLength - (why === 'partial-frame' ? 2 : 0)
  const header = new DataView(buffer)
  header.setUint32(4, length - 8, true)
  if (why === 'partial-frame') header.setUint32(pos + 4, length - pos - 8, true)
  const file = new Blob([buffer.slice(0, pos), insert, buffer.slice(pos)]).slice(0, length)
  await expect(convertRecording(file)).rejects.toThrow()
})
it.each([6, 7])('requires 8-bit companded WAV for format %i including extensible headers', async (format) => {
  for (const extended of [false, true]) {
    const bytes = await (await wav()).arrayBuffer()
    const view = new DataView(bytes)
    view.setUint16(20, extended ? 65534 : format, true)
    if (extended) {
      view.setUint32(16, 40, true)
      view.setUint32(4, bytes.byteLength + 16, true)
    }
    const extension = new DataView(new ArrayBuffer(extended ? 24 : 0))
    if (extended) {
      extension.setUint16(0, 22, true)
      extension.setUint16(8, format, true)
      new Uint8Array(extension.buffer).set([16, 0, 128, 0, 0, 170, 0, 56, 155, 113], 14)
    }
    for (const bits of [8, 4, 16]) {
      view.setUint16(34, bits, true)
      view.setUint16(32, bits / 4, true)
      view.setUint32(28, (48000 * bits) / 4, true)
      const file = new Blob([bytes.slice(0, 36), extension.buffer, bytes.slice(36)])
      if (bits === 8) await expect(convertRecording(file)).resolves.toBeTruthy()
      else await expect(convertRecording(file)).rejects.toThrow()
    }
  }
})

it('never uploads a recording when local speech is selected', async () => {
  const local = { ...s, localSpeech: 'ja' as const }
  expect(recordingLanguage(record, local)).toBeNull()
  const get = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error())
  try {
    await expect(transcribeRecording(audio, record, local, new AbortController().signal, () => true)).rejects.toThrow()
    expect(get).not.toHaveBeenCalled()
  } finally {
    get.mockRestore()
  }
})
