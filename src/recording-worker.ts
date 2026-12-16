import { convertRecording } from './audio/recording'

self.onmessage = async (event: MessageEvent<Blob>) => {
  try {
    const result = await convertRecording(event.data)
    self.postMessage(result, { transfer: [result.wav] })
  } catch {
    self.postMessage(null)
  }
}
