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
// Mediabunny tolerates unfinished WAV streams and clamps declared lengths to available bytes.
// A paid file upload requires a finalized RIFF container with complete chunks.
async function checkWave(file: Blob) {
  const header = new DataView(await file.slice(0, 12).arrayBuffer())
  if (header.getUint32(0) !== 0x52494646 || header.getUint32(4, true) + 8 !== file.size) throw new Error()
  let offset = 12
  let data = false
  for (let n = 0; offset < file.size; n++) {
    if (n >= 1024) throw new Error()
    const chunk = new DataView(await file.slice(offset, offset + 8).arrayBuffer())
    const size = chunk.getUint32(4, true)
    if (chunk.getUint32(0) === 0x64617461) {
      if (data || !size) throw new Error()
      data = true
    }
    offset += 8 + size + (size % 2)
  }
  if (!data || offset !== file.size) throw new Error()
}
export async function convertRecording(file: Blob) {
  if (!file.size || file.size > 64 * 1024 * 1024) throw new Error()
  const input = new Input({ formats: [MP4, WAVE, MP3, WEBM, OGG, FLAC, ADTS], source: new BlobSource(file) })
  try {
    if ((await input.getFormat()) === WAVE) await checkWave(file)
    const audio = await input.getAudioTracks()
    const track = audio[0]
    if (!track || audio.length !== 1 || (await input.getVideoTracks()).length) throw new Error()
    const inputRate = await track.getSampleRate()
    if (!Number.isInteger(inputRate) || inputRate < 8000 || inputRate > 192000) throw new Error()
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
