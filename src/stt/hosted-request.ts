import OpenAI from 'openai'
import { z } from 'zod'
import { credentialFor, type SttRecord, validateSttRecord } from '../config'
import { abortable } from '../llm/client'
import { limitedBody } from '../search'
import { hostedLines } from './hosted-tags'

export async function requestHosted(
  record: SttRecord,
  wav: ArrayBuffer,
  session: string,
  mode: 'live' | 'replay',
  signal: AbortSignal,
  dispatch: () => void,
) {
  signal.throwIfAborted()
  const apiKey = credentialFor(record.endpoint)
  const baseURL = record.endpoint.baseUrl
  if (
    !apiKey ||
    record.presetId !== 'hosted' ||
    validateSttRecord(record).length ||
    !z.uuidv4().safeParse(session).success
  )
    throw Error()
  const language =
    record.languageMode === 'multi' ? undefined : record.languageMode === 'ja' ? 'ja' : record.pinnedLanguage
  let sent = false
  const sdk = new OpenAI({
    apiKey,
    baseURL,
    organization: null,
    project: null,
    maxRetries: 0,
    logLevel: 'off',
    dangerouslyAllowBrowser: true,
    timeout: mode === 'live' ? 12000 : 180000,
    fetch: async (url, init) => {
      signal.throwIfAborted()
      // The SDK checks FormData support using a local data URL.
      if (url === 'data:,' && init === undefined) return new Response()
      if (
        sent ||
        url !== baseURL + '/audio/transcriptions' ||
        init?.method !== 'POST' ||
        validateSttRecord(record).length ||
        apiKey !== credentialFor(record.endpoint)
      )
        throw Error()
      init.signal?.throwIfAborted()
      sent = true
      dispatch()
      signal.throwIfAborted()
      const res = await fetch(url, {
        ...init,
        headers: { Authorization: 'Bearer ' + apiKey, 'X-Session-ID': session, 'X-Audio-Mode': mode },
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      })
      if (!res.ok) {
        void res.body?.cancel().catch(() => {})
        return Response.json({}, { status: res.status })
      }
      const body = limitedBody(res, signal, mode === 'live' ? 65536 : 8 * 1024 * 1024)
      return new Response(body.body, { headers: { 'content-type': 'application/json' } })
    },
  })
  const reply = await abortable(
    sdk.audio.transcriptions.create(
      {
        file: new File([wav], 'speech.wav', { type: 'audio/wav' }),
        model: record.model,
        response_format: 'json',
        ...(language && { language }),
      },
      { signal },
    ),
    signal,
  )
  signal.throwIfAborted()
  const result = hostedLines(reply, mode)
  if (
    reply.text.includes(apiKey) ||
    result.lines
      .map((l) => l.text)
      .join('')
      .includes(apiKey)
  )
    throw Error()
  return result
}
