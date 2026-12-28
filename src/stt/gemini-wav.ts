import { AudioSample, AudioSampleSource, BufferTarget, Output, WavOutputFormat } from 'mediabunny'

export async function speechWav(pcm: Float32Array) {
  if (!pcm.length || pcm.length > 16000 * 11) throw Error()
  return monoWav(pcm)
}

export async function archiveWav(pcm: Int16Array) {
  if (!pcm.length || pcm.length > 16000 * 60) throw Error()
  return monoWav(pcm)
}

async function monoWav(pcm: Float32Array | Int16Array) {
  const target = new BufferTarget()
  const output = new Output({ format: new WavOutputFormat(), target })
  const source = new AudioSampleSource({ codec: 'pcm-s16' })
  output.addAudioTrack(source)
  const frame = new AudioSample({
    format: pcm instanceof Int16Array ? 's16' : 'f32',
    sampleRate: 16000,
    numberOfChannels: 1,
    data: pcm,
    timestamp: 0,
  })
  try {
    await output.start()
    await source.add(frame)
    await output.finalize()
  } catch (error) {
    await output.cancel().catch(() => {})
    throw error
  } finally {
    frame.close()
  }
  if (target.buffer?.byteLength !== 44 + 2 * pcm.length) throw Error()
  return target.buffer
}

export async function encodeSpeech(pcm: Float32Array) {
  const bytes = new Uint8Array(await speechWav(pcm))
  let binary = ''
  for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384))
  return btoa(binary)
}
