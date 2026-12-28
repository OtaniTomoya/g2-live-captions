import { exhausted, msUntilDeadline, onOpen, onResults } from './budget'
import { Pump } from './pump'
import { type Fault, openSpeech } from './realtime-socket'
import { SegmentedStt } from './segmented'
import { normalizeText } from './timeline'
import type { SttText } from './types'
export class RealtimeStt extends SegmentedStt {
  protected open() {
    if (!this.running) return
    if (exhausted(this.budget, performance.now())) return this.giveUp()
    const cycle = new AbortController()
    this.cycle = cycle
    const live = () => !cycle.signal.aborted
    const pump = new Pump()
    let partial = false
    let continued = false
    let worker: Worker | undefined
    let connected = false
    let prepared = false
    let active = false
    let deadline: ReturnType<typeof setTimeout> | undefined
    let stalled: ReturnType<typeof setTimeout> | undefined
    let result: ReturnType<typeof setTimeout> | undefined
    let quiet: ReturnType<typeof setTimeout> | undefined
    let flush = false
    let sentEnd = false
    const clearPreview = () => {
      if (!partial) return
      partial = false
      const now = Date.now()
      this.emit({ type: 'partial', text: '', speaker: 'unknown', startMs: now, endMs: now })
    }
    cycle.signal.addEventListener(
      'abort',
      () => {
        worker?.terminate()
        clearTimeout(deadline)
        clearTimeout(stalled)
        clearTimeout(result)
        clearTimeout(quiet)
      },
      { once: true },
    )
    const fail = (fault: Fault) => {
      if (!live()) return
      if (this.finishing) return this.shutdown()
      this.close()
      this.queue.dropped += pump.turns.dropped
      const remaining = this.queue.drain()
      for (const f of [...pump.take(), ...remaining]) this.queue.push(f)
      publish(pump.turns.salvage(), () => this.running && !this.cycle)
      clearPreview()
      if (!this.running || this.cycle) return
      this.recover(fault)
    }
    const language =
      this.record.languageMode === 'multi'
        ? {}
        : { language: this.record.languageMode === 'ja' ? 'ja' : this.record.pinnedLanguage }
    const preview = (line: SttText | undefined) => {
      if (!line || !live() || this.finishing) return
      partial = true
      this.emit({ ...line, ...language, type: 'partial', text: normalizeText(line.text) })
    }
    const publish = (lines: ReturnType<typeof pump.turns.complete>, current: () => boolean) => {
      for (const { capped, ...line } of lines) {
        if (!current()) return
        const text = normalizeText(line.text)
        if (this.finishing) {
          if (text) this.finishing.lines.push({ ...line, ...language, text })
          continue
        }
        this.emit({ type: 'results', isFinal: true, hasSpeech: !!text })
        if (!current()) return
        if (text) {
          continued = true
          partial = false
          this.emit({ ...line, ...language, type: 'final', text })
        } else clearPreview()
        if (continued && !capped && current()) {
          continued = false
          this.emit({ type: 'utteranceEnd', at: line.endMs })
        }
      }
    }
    const watch = () => {
      if (pump.turns.pendingResult && result === undefined) result = setTimeout(() => fail('service'), 15000)
    }
    const drain = () => {
      if (!live() || !active || !worker || !send) return
      try {
        pump.flush(send, live)
        if (!live()) return
        watch()
        if (pump.waiting) return
        if (this.finishing && sentEnd) {
          if (!pump.turns.pendingResult) {
            this.finishing.done({
              lines: this.finishing.lines,
              incomplete: this.droppedFrames > 0 || pump.buffered > 0,
            })
            this.shutdown()
          }
          return
        }
        if (!this.queue.length && !flush && !this.finishing) return
        const frames = this.queue.drain()
        sentEnd = !!this.finishing && !frames.length
        flush = false
        pump.accept(frames)
        stalled = setTimeout(() => fail('service'), 5000)
        worker.postMessage(frames)
        clearTimeout(quiet)
        if (frames.length && !this.finishing)
          quiet = setTimeout(() => {
            flush = true
            drain()
          }, 900)
      } catch {
        fail('network')
      }
    }
    const start = () => {
      if (!prepared || !connected || !live() || active) return
      if (exhausted(this.budget, performance.now())) return this.giveUp()
      clearTimeout(deadline)
      this.budget = onOpen(this.budget, performance.now())
      active = true
      this.drain = drain
      this.interrupt = () => {
        if (pump.buffered || pump.turns.pendingResult || pump.working) fail('network')
      }
      this.status({ kind: 'listening' })
      drain()
    }
    let send: ReturnType<typeof openSpeech>
    deadline = setTimeout(
      () => fail('network'),
      Math.min(12000, msUntilDeadline(this.budget, performance.now()) ?? 60000),
    )
    try {
      send = openSpeech(
        this.record,
        cycle.signal,
        () => {
          connected = true
          start()
        },
        (e) => {
          switch (e.type) {
            case 'input_audio_buffer.committed':
              pump.turns.ack(e.item_id)
              drain()
              break
            case 'conversation.item.input_audio_transcription.failed':
              fail('service')
              break
            case 'conversation.item.input_audio_transcription.delta':
              if (e.delta === undefined) return
              preview(pump.turns.delta(e.item_id, e.delta))
              if (live()) this.budget = onResults(this.budget)
              if (live()) this.emit({ type: 'results', isFinal: false, hasSpeech: !!e.delta.trim() })
              break
            case 'conversation.item.input_audio_transcription.completed': {
              const lines = pump.turns.complete(e.item_id, e.transcript)
              this.budget = onResults(this.budget)
              if (!lines.length) return
              clearTimeout(result)
              result = undefined
              watch()
              publish(lines, live)
              drain()
              preview(pump.turns.preview)
            }
          }
        },
        fail,
        this.tuning.languageHints,
      )
      if (!live()) return
      worker = new Worker(new URL('./realtime-worker.ts', import.meta.url), { type: 'module' })
      worker.onerror = (e) => {
        e.preventDefault()
        fail('service')
      }
      worker.onmessageerror = () => fail('service')
      worker.onmessage = ({ data }) => {
        if (!live()) return
        try {
          if (!prepared && data === 'ready') {
            prepared = true
            start()
            return
          }
          clearTimeout(stalled)
          pump.receive(data.packets, data.retained)
          drain()
        } catch {
          fail('service')
        }
      }
    } catch {
      fail('config')
    }
  }
}
