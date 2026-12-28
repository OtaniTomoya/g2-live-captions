import { liveQuery } from 'dexie'
import type { Settings } from '../config'
import type { AppDB, VoiceProfile } from '../db'
import type { Segment } from '../transcript/store'
import {
  advanceVoiceClock,
  revokeVoices,
  scopeCurrent,
  type VoiceScope,
  validVoiceClock,
  voiceName,
  voiceRevoked,
  voiceUsable,
} from '../voice-profiles'
import { eligible, expired, type LearningInput, learnVoice, type SourceLine } from './learn-voice'
import { verifyFile, voiceFile, voiceRevision } from './model'
import type { PcmFrame, SttText } from './types'
import { VoiceEvidence, type VoiceLabel, type VoiceWindow } from './voice-evidence'

export class LiveVoice {
  private registration?: { db: AppDB; scope: VoiceScope; settings: Settings; profiles: VoiceProfile[] }
  private evidence?: VoiceEvidence
  private worker?: Worker
  private abort = new AbortController()
  private timer: ReturnType<typeof setTimeout> | undefined
  private valid = () => true
  private queued: PcmFrame[] = []
  private samples = 0
  private busy = false
  private generation = 0
  private sent = 0
  private reset = false
  private first = Infinity
  private last = -Infinity
  private lines = new WeakMap<Segment, SourceLine>()
  labels = new Map<number, VoiceLabel>()
  ready = false
  constructor(
    private changed: () => void,
    private fail: () => void,
  ) {}
  start(db: AppDB, scope: VoiceScope, settings: Settings) {
    const signal = this.abort.signal
    const failed = () => {
      if (!signal.aborted) {
        this.stop()
        this.fail()
      }
    }
    this.timer = setTimeout(failed, 30000)
    let started = false
    const sub = liveQuery(async () => {
      try {
        if (!(await scopeCurrent(db, scope))) return null
        return await db.voices.where({ modeId: scope.modeId }).toArray()
      } catch {
        return null
      }
    }).subscribe({
      error: failed,
      next: (profiles) => {
        if (signal.aborted) return
        if (
          started ||
          !profiles ||
          profiles.some(
            (p) =>
              p.revision !== voiceRevision ||
              !(p.vector instanceof Float32Array) ||
              p.vector.length !== 256 ||
              !p.vector.every(Number.isFinite) ||
              Math.abs(Math.hypot(...p.vector) - 1) > 0.001 ||
              (p.self ? p.name !== '自分' : !voiceName(p.name, settings)),
          )
        )
          return failed()
        started = true
        this.registration = { db, scope, settings, profiles }
        this.evidence = new VoiceEvidence(profiles)
        void this.load(db, failed).catch(failed)
      },
    })
    signal.addEventListener('abort', () => sub.unsubscribe(), { once: true })
  }
  private async load(db: AppDB, failed: () => void) {
    const signal = this.abort.signal
    const temporary = this.registration?.profiles.filter((p) => p.expiresAt !== undefined) ?? []
    if (temporary.length) {
      const next = await db.transaction('rw', db.voiceClock, async () => {
        const clock = await db.voiceClock.get('clock')
        const updated = advanceVoiceClock(clock)
        if (
          signal.aborted ||
          !validVoiceClock(clock, updated.at) ||
          temporary.some((p) => updated.invalid.includes(p.id))
        )
          throw new Error()
        await db.voiceClock.put(updated)
        return updated
      })
      signal.throwIfAborted()
      const now = next.at
      if (temporary.some((p) => voiceRevoked(db, p.id) || !voiceUsable(p, now, next.logical))) return failed()
      const deadline = temporary.reduce((t, p) => Math.min(t, p.expiresAt!), Infinity)
      const earliest = temporary.reduce((t, p) => Math.min(t, p.elapsedDeadline ?? p.expiresAt!), Infinity)
      const elapsedEnd = next.tick + (earliest - next.logical)
      let observed = now
      let timer: ReturnType<typeof setTimeout>
      this.valid = () => {
        const current = Date.now()
        if (current < observed || current >= deadline || performance.now() >= elapsedEnd) {
          const invalid = temporary.filter(
            (p) =>
              current < observed ||
              p.expiresAt! <= current ||
              (p.elapsedDeadline ?? p.expiresAt!) <= next.logical + (performance.now() - next.tick),
          )
          void revokeVoices(db, invalid).catch(() => {}) // Remain blocked until the next scheduled cleanup.
          failed()
          return false
        }
        observed = current
        return true
      }
      const check = () => {
        if (!signal.aborted && this.valid())
          timer = setTimeout(check, Math.max(1, Math.min(60000, deadline - observed, elapsedEnd - performance.now())))
      }
      signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
      check()
      if (signal.aborted) return
    }
    const file = await db.voiceFiles.get(voiceFile.path)
    if (!file) throw new Error()
    await verifyFile(voiceFile, file.bytes)
    signal.throwIfAborted()
    if (!this.valid()) return
    const worker = new Worker(new URL('./voice-worker.ts', import.meta.url), { type: 'module' })
    this.worker = worker
    worker.onerror = (e) => {
      e.preventDefault()
      failed()
    }
    worker.onmessageerror = failed
    worker.onmessage = ({ data }) => {
      if (signal.aborted || !this.valid()) return
      clearTimeout(this.timer)
      if (!this.ready) {
        if (data !== 'ready') return failed()
        this.ready = true
        this.changed()
        return
      }
      if (!Array.isArray(data) || !this.busy) return failed()
      this.busy = false
      if (this.sent === this.generation && data.length) {
        for (const w of data as VoiceWindow[]) this.evidence?.add(w)
        this.changed()
      }
      this.dispatch()
    }
    worker.postMessage({ bytes: file.bytes, live: true }, [file.bytes])
  }
  push(frame: PcmFrame) {
    if (!this.ready || !frame.samples.length || !this.valid()) return
    const from = frame.at - frame.samples.length / 16
    if (frame.at < this.last || (this.last !== -Infinity && Math.abs(from - this.last) >= 250)) this.gap()
    if (this.samples + frame.samples.length > 48000 || this.queued.length >= 256) {
      this.stop()
      this.fail()
      return
    }
    this.first = Math.min(this.first, from)
    this.last = frame.at
    this.queued.push({ ...frame, samples: frame.samples.slice() })
    this.samples += frame.samples.length
    this.dispatch()
  }
  private dispatch() {
    if (this.busy || !this.worker || !this.samples) return
    this.busy = true
    this.sent = this.generation
    const frames = this.queued
    this.queued = []
    this.samples = 0
    const fail = () => {
      this.stop()
      this.fail()
    }
    this.timer = setTimeout(fail, 5000)
    try {
      this.worker.postMessage(
        { frames, reset: this.reset },
        frames.map((f) => f.samples.buffer),
      )
      this.reset = false
    } catch {
      fail()
    }
  }
  remember(event: SttText, segments: readonly Segment[]) {
    const { endMs, speaker } = event
    const startMs = event.voiceStartMs ?? event.startMs
    if (
      !this.ready ||
      event.startMs < this.first ||
      startMs < event.startMs ||
      startMs - event.startMs > 256 ||
      endMs > this.last ||
      !(startMs < endMs) ||
      (event.searchEpoch ?? 0) < 0 ||
      (event.translationEpoch ?? 0) < 0
    )
      return
    if (!segments.length || segments[0]?.continuation) return
    const line = { startMs, endMs, speaker, count: segments.length }
    for (const segment of segments) this.lines.set(segment, line)
  }
  async learn(input: LearningInput) {
    const registration = this.registration,
      evidence = this.evidence
    if (!registration || !this.ready || !evidence || !this.valid()) return expired
    return learnVoice(registration, input, this.abort.signal, () =>
      this.valid() ? eligible(input, evidence.recent(), this.lines) : [],
    )
  }
  refresh(segments: readonly Segment[], edited: WeakSet<Segment>) {
    if (!this.valid()) return
    const labels = new Map<number, VoiceLabel>()
    for (const seg of segments) {
      const line = this.lines.get(seg)
      const label = line && !edited.has(seg) && this.evidence?.estimate(line)
      if (label) labels.set(seg.id, label)
    }
    this.labels = labels
  }
  gap() {
    this.generation++
    this.queued = []
    this.samples = 0
    this.reset = true
    this.first = Infinity
    this.last = -Infinity
    this.lines = new WeakMap()
    this.evidence?.clear()
    this.labels = new Map()
    if (this.ready) this.changed()
  }
  stop() {
    this.valid = () => false
    this.ready = false
    delete this.registration
    delete this.evidence
    this.abort.abort()
    clearTimeout(this.timer)
    this.worker?.terminate()
    this.gap()
  }
}
