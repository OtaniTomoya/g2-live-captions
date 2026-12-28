import OpenAI from 'openai'
import { credentialFor, type Settings, type SttRecord, validateSttRecord } from '../config'
import type { AppDB } from '../db'
import { unsafeTranscript } from '../glasses/text'
import { LLM_FAILURE_MESSAGE, reserveCheck } from '../llm/check'
import { exhausted, msUntilDeadline, onOpen, onResults } from './budget'
import { STT_TEST_MESSAGE, type SttTestResult, type SttTuning } from './deepgram'
import { SpeechBatch } from './gemini-queue'
import { requestSpeech } from './gemini-request'
import { encodeSpeech, speechWav } from './gemini-wav'
import { requestHosted } from './hosted-request'
import { splitHosted } from './hosted-tags'
import type { Fault } from './realtime-socket'
import { SegmentedStt } from './segmented'
import { STT_REASON } from './types'

export function speechBudget(d: { db: AppDB; getSettings: () => Settings }, now: () => number) {
  return {
    unsafeSpeech: (text: string) => unsafeTranscript(text, d.getSettings()),
    reserveSpeech: async (signal: AbortSignal) => {
      const denied = await reserveCheck(d.db, now, () => d.getSettings().caps.dailyCalls, signal)
      if (denied) throw denied === LLM_FAILURE_MESSAGE.cap ? 'quota' : 'storage'
    },
  }
}
function failure(error: unknown): Fault | 'storage' {
  if (error === 'storage' || error === 'quota') return error
  if (error instanceof OpenAI.APIError) {
    switch (error.status) {
      case 401:
      case 403:
        return 'auth'
      case 429:
      case 402:
        return 'quota'
      case 400:
      case 404:
      case 422:
        return 'config'
      case undefined:
        return 'network'
    }
  }
  return 'service'
}
export async function probeBatch(
  record: SttRecord,
  reserve: SttTuning['reserveSpeech'],
  ms = 12000,
  signal = new AbortController().signal,
  unsafe?: SttTuning['unsafeSpeech'],
): Promise<SttTestResult> {
  const key = credentialFor(record.endpoint)
  const hosted = record.presetId === 'hosted'
  if (hosted && unsafe?.(record.model)) return { result: 'config', message: STT_TEST_MESSAGE.config }
  if (!key || (!hosted && (record.presetId !== 'gemini-speech' || !reserve)) || validateSttRecord(record).length)
    return { result: 'config', message: STT_TEST_MESSAGE.config }
  try {
    const silence = new Float32Array(8000)
    if (hosted)
      await requestHosted(
        record,
        await speechWav(silence),
        crypto.randomUUID(),
        'live',
        AbortSignal.any([signal, AbortSignal.timeout(ms)]),
        () => {},
      )
    else if (reserve) await requestSpeech(key, await encodeSpeech(silence), '', signal, reserve, () => {}, ms)
    return { result: 'ok', message: STT_TEST_MESSAGE.ok }
  } catch (e) {
    if (signal.aborted) return { result: 'network', message: LLM_FAILURE_MESSAGE.aborted }
    const result = failure(e)
    if (result === 'quota' || result === 'storage') return { result: 'service', message: STT_REASON[result] }
    if (e instanceof Error && e.message === 'cancelled') return { result: 'timeout', message: STT_TEST_MESSAGE.timeout }
    return { result, message: STT_TEST_MESSAGE[result] }
  }
}

export class BatchStt extends SegmentedStt {
  private sessionId?: string
  protected open() {
    if (!this.running) return
    if (exhausted(this.budget, performance.now())) return this.giveUp()
    const key = credentialFor(this.record.endpoint)
    const reserve = this.tuning.reserveSpeech
    if (!key) return this.recover('auth')
    const hosted = this.record.presetId === 'hosted'
    if (hosted && this.tuning.unsafeSpeech?.(this.record.model)) return this.recover('config')
    if ((!hosted && (!reserve || this.record.presetId !== 'gemini-speech')) || validateSttRecord(this.record).length)
      return this.recover('config')
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return this.recover('network')
    const language =
      this.record.languageMode === 'multi'
        ? undefined
        : this.record.languageMode === 'ja'
          ? 'ja'
          : this.record.pinnedLanguage
    const hint = language
      ? 'Source language: ' + language
      : this.tuning.languageHints?.length
        ? 'Detect language. Expect Japanese or English.'
        : 'Detect language.'
    const cycle = new AbortController()
    this.cycle = cycle
    const { signal } = cycle
    const batch = new SpeechBatch()
    let worker: Worker
    let continued = false
    let flush = false
    let ending = false
    let quiet: ReturnType<typeof setTimeout> | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    const fail = (fault: Fault | 'storage') => {
      if (signal.aborted) return
      if (this.finishing) return this.shutdown()
      this.close()
      this.queue.dropped += batch.lost
      const remaining = this.queue.drain()
      for (const f of [...batch.close(), ...remaining]) this.queue.push(f)
      this.recover(fault)
    }
    const drain = () => {
      if (signal.aborted || batch.busy) return
      if (ending && this.finishing) {
        this.finishing.done({ lines: this.finishing.lines, incomplete: this.droppedFrames > 0 || batch.buffered > 0 })
        this.shutdown()
        return
      }
      if (!this.queue.length && !flush && !this.finishing) return
      const frames = this.queue.drain()
      ending = !!this.finishing && !frames.length
      flush = false
      clearTimeout(quiet)
      try {
        batch.begin(frames)
        deadline = setTimeout(() => fail('service'), 5000)
        worker.postMessage(frames)
        if (frames.length && !this.finishing)
          quiet = setTimeout(() => {
            flush = true
            drain()
          }, 900)
      } catch {
        fail('service')
      }
    }
    try {
      worker = new Worker(new URL('./gemini-worker.ts', import.meta.url), { type: 'module' })
      signal.addEventListener(
        'abort',
        () => {
          worker.terminate()
          clearTimeout(deadline)
          clearTimeout(quiet)
        },
        { once: true },
      )
      deadline = setTimeout(
        () => fail('service'),
        Math.min(12000, msUntilDeadline(this.budget, performance.now()) ?? 60000),
      )
      worker.onerror = (e) => {
        e.preventDefault()
        fail('service')
      }
      worker.onmessageerror = () => fail('service')
      worker.onmessage = async ({ data }) => {
        if (signal.aborted) return
        clearTimeout(deadline)
        if (data === 'ready' && !this.drain) {
          if (exhausted(this.budget, performance.now())) return this.giveUp()
          this.budget = onOpen(this.budget, performance.now())
          this.drain = drain
          this.interrupt = () => {
            if (batch.buffered || batch.busy) fail('network')
          }
          this.status({ kind: 'listening' })
          drain()
          return
        }
        try {
          await batch.consume(
            data,
            async (chunk, dispatch) => {
              if (hosted) {
                this.sessionId ??= this.tuning.hostedSession ?? crypto.randomUUID()
                const result = await requestHosted(
                  this.record,
                  await speechWav(chunk.audio),
                  this.sessionId,
                  'live',
                  AbortSignal.any([signal, AbortSignal.timeout(12000)]),
                  dispatch,
                )
                const { text, context } = splitHosted(result.lines, chunk.startMs)
                if (
                  this.tuning.unsafeSpeech?.(text) ||
                  context.some((item) => this.tuning.unsafeSpeech?.(item.label + ' ' + item.text))
                )
                  throw Error()
                return {
                  text,
                  context,
                  tagged: result.lines.some((l) => l.kind === 'speech' && l.label),
                  ...(result.language && { language: result.language }),
                }
              }
              if (!reserve) throw Error()
              const audio = await encodeSpeech(chunk.audio)
              return requestSpeech(key, audio, hint, signal, reserve, dispatch)
            },
            ({ audio, from, through, capped, ...meta }, result) => {
              this.budget = onResults(this.budget)
              if ('context' in result && result.context.length && !this.finishing)
                this.tuning.onSpeechContext?.(result.context)
              if (signal.aborted) return
              const lang = language || result.language
              const line = {
                ...meta,
                ...('tagged' in result && result.tagged && { speaker: 'unknown' as const }),
                text: result.text,
                ...(lang && { language: lang }),
              }
              if (this.finishing) {
                if (result.text) this.finishing.lines.push(line)
                return
              }
              this.emit({ type: 'results', isFinal: true, hasSpeech: !!result.text })
              if (signal.aborted) return
              if (result.text) {
                continued = true
                this.emit({ ...line, type: 'final' })
              }
              if (!signal.aborted && continued && !capped) {
                continued = false
                this.emit({ type: 'utteranceEnd', at: meta.endMs })
              }
            },
          )
          drain()
        } catch (error) {
          fail(failure(error))
        }
      }
    } catch {
      fail('config')
    }
  }
}
