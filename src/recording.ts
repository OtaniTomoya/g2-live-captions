import { DeepgramClient } from '@deepgram/sdk'
import { z } from 'zod'
import { containsCredential, type Settings, type SttRecord, validateSttRecord } from './config'
import { unsafeTranscript } from './glasses/text'
import { abortable } from './llm/client'
import { limitedBody } from './search'
import { sdkTarget } from './stt/deepgram'

const origin = 'https://api.deepgram.com'
export const recordingBase = origin + '/v1'
export type Recording = { wav: ArrayBuffer; seconds: number }
export function recordingLanguage(r: SttRecord, s: Settings) {
  if (
    s.localSpeech ||
    r.endpoint.baseUrl !== recordingBase ||
    validateSttRecord(r).length ||
    sdkTarget(r)?.baseUrl !== origin
  )
    return null
  const lang = r.languageMode === 'pinned' ? r.pinnedLanguage : r.languageMode
  return containsCredential(lang, s) ? null : lang
}

export async function prepareRecording(file: File, lifetime: AbortSignal): Promise<Recording> {
  lifetime.throwIfAborted()
  if (!file.size || file.size > 64 * 1024 * 1024) throw new Error()
  const worker = new Worker(new URL('./recording-worker.ts', import.meta.url), { type: 'module' })
  try {
    return await abortable(
      new Promise<Recording>((resolve, reject) => {
        worker.onmessage = ({ data }) => (data ? resolve(data) : reject(new Error()))
        worker.onerror = (e) => {
          e.preventDefault()
          reject(new Error())
        }
        worker.onmessageerror = () => reject(new Error())
        worker.postMessage(file.slice())
      }),
      AbortSignal.any([lifetime, AbortSignal.timeout(120000)]),
    )
  } finally {
    worker.terminate()
  }
}

const responseSchema = z.object({
  results: z.object({
    channels: z.tuple([z.object({ alternatives: z.array(z.object({ transcript: z.string().trim().min(1) })).min(1) })]),
  }),
})
export class UnsafeRecordingText extends Error {}
export function recordingText(response: unknown, settings: Settings) {
  const text = responseSchema.parse(response).results.channels[0].alternatives[0]?.transcript
  if (!text || text.length > 200000) throw new Error()
  if (unsafeTranscript(text, settings)) throw new UnsafeRecordingText()
  const lines: string[] = []
  for (const line of text.split(/\r\n|[\r\n\u2028\u2029]/u)) {
    let current = ''
    for (const word of line.split(/(?<=[。！？.!?\s])/u)) {
      if (current.length + word.length > 1800 && current) {
        lines.push(current)
        current = ''
      }
      for (const ch of word) {
        if (current.length + ch.length > 1800) {
          lines.push(current)
          current = ''
        }
        current += ch
      }
    }
    if (current) lines.push(current)
  }
  return lines.join('\n')
}

export async function transcribeRecording(
  recording: Recording,
  record: SttRecord,
  settings: Settings,
  lifetime: AbortSignal,
  valid: () => boolean,
) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(180000)])
  const target = sdkTarget(record)
  const language = recordingLanguage(record, settings)
  if (!language || !target || settings.privateMode || !settings.sttProviders.includes(record) || !valid())
    throw new Error()
  signal.throwIfAborted()
  let sent = false
  const client = new DeepgramClient({
    baseUrl: origin,
    apiKey: target.apiKey,
    fetch: async (input, init) => {
      const request = new Request(input, {
        ...init,
        signal,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      })
      const url = new URL(request.url)
      if (sent || url.origin !== origin || url.pathname !== '/v1/listen' || request.method !== 'POST' || !valid())
        throw new Error()
      signal.throwIfAborted()
      sent = true
      const res = await fetch(request)
      if (!res.ok) {
        void res.body?.cancel().catch(() => {})
        return new Response('{}', { status: res.status })
      }
      return limitedBody(res, signal, 8 * 1024 * 1024)
    },
  })
  const response = await abortable(
    client.listen.v1.media.transcribeFile(
      new Blob([recording.wav], { type: 'audio/wav' }),
      { model: 'nova-3', language, smart_format: true, mip_opt_out: true },
      { maxRetries: 0, timeoutInSeconds: 180, abortSignal: signal },
    ),
    signal,
  )
  signal.throwIfAborted()
  if (!valid()) throw new Error()
  return recordingText(response, settings)
}
