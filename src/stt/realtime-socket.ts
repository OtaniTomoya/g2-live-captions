import { OpenAIRealtimeWebSocket } from 'openai/realtime/websocket'
import type { RealtimeServerEvent } from 'openai/resources/realtime/realtime'
import { toLeBytes } from '../audio/input'
import { credentialFor, type SttRecord, validateSttRecord } from '../config'
import { REALTIME_MODEL, REALTIME_URL } from '../providers'
export type Fault = 'auth' | 'config' | 'quota' | 'service' | 'network'
export function openSpeech(
  record: SttRecord,
  signal: AbortSignal,
  ready: () => void,
  event: (e: RealtimeServerEvent) => void,
  fail: (fault: Fault) => void,
  hints?: readonly string[],
) {
  const apiKey = credentialFor(record.endpoint)
  if (signal.aborted) return
  if (!apiKey || record.presetId !== 'realtime' || validateSttRecord(record).length) {
    fail(record.endpoint.baseUrl === REALTIME_URL && !apiKey ? 'auth' : 'config')
    return
  }
  const sdk = new OpenAIRealtimeWebSocket(
    {
      intent: 'transcription',
      dangerouslyAllowBrowser: true,
      onURL(url) {
        if (url.href !== REALTIME_URL + '?intent=transcription') throw Error()
      },
    },
    { apiKey, baseURL: 'https://api.openai.com/v1' },
  )
  let configured = false
  let requested = false
  const live = () => !signal.aborted
  sdk.on('error', (e) => {
    if (!live()) return
    const code = e.error?.code
    fail(
      code === 'invalid_api_key' || code === 'invalid_authentication'
        ? 'auth'
        : code === 'insufficient_quota'
          ? 'quota'
          : code === 'rate_limit_exceeded'
            ? 'service'
            : e.error?.type === 'invalid_request_error'
              ? 'config'
              : e.error
                ? 'service'
                : 'network',
    )
  })
  signal.addEventListener('abort', () => sdk.close(), { once: true })
  sdk.socket.addEventListener('close', () => {
    if (live()) fail('network')
  })
  const language =
    record.languageMode === 'multi'
      ? hints?.length
        ? { languages: [...hints] }
        : {}
      : { language: record.languageMode === 'ja' ? 'ja' : record.pinnedLanguage }
  sdk.socket.addEventListener('open', () => {
    if (!live() || requested) return
    requested = true
    sdk.send({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: { model: REALTIME_MODEL, ...language },
            turn_detection: null,
          },
        },
      },
    })
  })
  sdk.on('event', (e) => {
    if (!live() || e.type === 'error') return
    try {
      if (e.type === 'session.updated') {
        const input = e.session?.audio?.input
        if (
          !requested ||
          configured ||
          e.session?.type !== 'transcription' ||
          input?.turn_detection !== null ||
          input?.format?.type !== 'audio/pcm' ||
          input.format.rate !== 24000 ||
          input.transcription?.model !== REALTIME_MODEL ||
          (input.transcription.language ?? undefined) !== language.language ||
          JSON.stringify(input.transcription.languages ?? []) !== JSON.stringify(language.languages ?? [])
        )
          return fail('config')
        configured = true
        ready()
      } else if (configured) event(e)
    } catch {
      fail('service')
    }
  })
  const check = () => {
    if (!live() || !configured || sdk.socket.bufferedAmount > 320000) throw Error()
  }
  const send = (samples: Int16Array, commit: boolean) => {
    check()
    const bytes = toLeBytes(samples)
    for (let i = 0; live() && i < bytes.length; i += 16384) {
      const audio = btoa(String.fromCharCode(...bytes.subarray(i, i + 16384)))
      sdk.send({ type: 'input_audio_buffer.append', audio })
    }
    if (live() && commit) sdk.send({ type: 'input_audio_buffer.commit' })
  }
  return Object.assign(send, { check })
}

import { STT_TEST_MESSAGE, type SttTestResult } from './deepgram'

export function probeRealtime(record: SttRecord, timeoutMs = 12000): Promise<SttTestResult> {
  return new Promise((resolve) => {
    const ac = new AbortController()
    let committed: string | undefined
    const timer = setTimeout(() => finish('timeout'), timeoutMs)
    function finish(kind: Fault | 'timeout' | 'ok') {
      if (ac.signal.aborted) return
      clearTimeout(timer)
      ac.abort()
      if (kind === 'quota') return resolve({ result: 'service', message: 'OpenAI の利用枠を確認してください' })
      if (kind === 'network')
        return resolve({ result: 'network', message: '接続できません。APIキーと通信状態を確認してください' })
      resolve({ result: kind, message: STT_TEST_MESSAGE[kind] })
    }
    try {
      const send = openSpeech(
        record,
        ac.signal,
        () => send?.(new Int16Array(12000), true),
        (e) => {
          if (e.type === 'input_audio_buffer.committed') {
            if (committed || typeof e.item_id !== 'string' || !e.item_id) return finish('service')
            committed = e.item_id
          }
          if (e.type === 'conversation.item.input_audio_transcription.failed') finish('service')
          if (e.type === 'conversation.item.input_audio_transcription.completed') {
            finish(committed && e.item_id === committed && typeof e.transcript === 'string' ? 'ok' : 'service')
          }
        },
        finish,
      )
    } catch {
      finish('config')
    }
  })
}
