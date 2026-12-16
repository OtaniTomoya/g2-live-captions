import {
  ADTS,
  BlobSource,
  BufferTarget,
  Conversion,
  FLAC,
  Input,
  MP3,
  MP4,
  OGG,
  Output,
  WAVE,
  WavOutputFormat,
  WEBM,
} from 'mediabunny'

const rate = 16000
const seconds = 1800
export async function convertRecording(file: Blob) {
  if (!file.size || file.size > 64 * 1024 * 1024) throw new Error()
  const input = new Input({ formats: [MP4, WAVE, MP3, WEBM, OGG, FLAC, ADTS], source: new BlobSource(file) })
  try {
    const audio = await input.getAudioTracks()
    const track = audio[0]
    if (!track || audio.length !== 1 || (await input.getVideoTracks()).length) throw new Error()
    const duration = await input.computeDuration(undefined, { skipLiveWait: true })
    if (
      !(duration > 0 && duration <= seconds) ||
      ![1, 2].includes(await track.getNumberOfChannels()) ||
      !(await track.canDecode())
    )
      throw new Error()
    const target = new BufferTarget()
    let count = 0
    const job = await Conversion.init({
      input,
      output: new Output({ format: new WavOutputFormat(), target }),
      tags: {},
      showWarnings: false,
      video: { discard: true },
      audio: {
        codec: 'pcm-s16',
        sampleRate: rate,
        numberOfChannels: 1,
        forceTranscode: true,
        process(frame) {
          count += frame.numberOfFrames
          if (count > rate * seconds || frame.sampleRate !== rate || frame.numberOfChannels !== 1) throw new Error()
          return frame
        },
      },
    })
    if (!job.isValid) throw new Error()
    await job.execute()
    if (
      !target.buffer ||
      !count ||
      target.buffer.byteLength !== count * 2 + 44 ||
      Math.abs(count / rate - duration) > 1
    )
      throw new Error()
    return { wav: target.buffer, seconds: count / rate }
  } finally {
    input.dispose()
  }
}
