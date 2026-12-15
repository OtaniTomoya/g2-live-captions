import { type EvenHubEvent, type OsEventTypeList, StartUpPageCreateResult } from '@evenrealities/even_hub_sdk'
import { type LlmCall, LlmError, type LlmFailure, type LlmTransport } from '../../src/llm/client'
import type { SttTuning } from '../../src/stt/deepgram'
import type { PcmFrame, SttEngine, SttEvent } from '../../src/stt/types'
import type { TranslateBridge } from '../../src/translate/controller'

/** Fakes for the translation build: bridge (lens + mic + events), STT engine and LLM transport. */

export class FakeStt implements SttEngine {
  started = 0
  stopped = 0
  restarted = 0
  pushed: PcmFrame[] = []
  constructor(
    readonly record: { languageMode: string; model?: string },
    readonly emit: (e: SttEvent) => void,
    readonly tuning: SttTuning,
    private readonly now: () => number = Date.now,
  ) {}
  get droppedFrames() {
    return 0
  }
  async start() {
    this.started++
  }
  async restart() {
    this.restarted++
  }
  async stop() {
    this.stopped++
  }
  push(f: PcmFrame) {
    this.pushed.push(f)
  }
  final(text: string, language?: string) {
    const at = this.now()
    this.emit({ type: 'final', text, speaker: 'other', startMs: at, endMs: at, ...(language ? { language } : {}) })
  }
}

export class StubTransport implements LlmTransport {
  calls: LlmCall[] = []
  reply: (c: LlmCall) => string | LlmError = () => '訳'
  preflight(): LlmFailure | null {
    return null
  }
  async complete(call: LlmCall, signal: AbortSignal) {
    return this.stream(call, signal, () => {})
  }
  async stream(call: LlmCall, _signal: AbortSignal, onText: (t: string) => void) {
    this.calls.push(call)
    const r = this.reply(call)
    if (r instanceof LlmError) throw r
    onText(r)
    return r
  }
}

export function fakeBridge(o: { holdPage?: boolean } = {}) {
  const handlers = new Set<(e: EvenHubEvent) => void>()
  const audio: { open: boolean; source?: unknown }[] = []
  const pages: string[] = []
  const texts: { id: number; content: string }[] = []
  let shutdowns = 0
  /** While set, mic opens wait for it (an open still pending in the bridge). */
  let gate: Promise<void> | null = null
  let openGate = () => {}
  /** While set, the start-up page create waits for it (glasses page not up yet). */
  let releasePage = () => {}
  const pageGate = o.holdPage ? new Promise<void>((r) => (releasePage = r)) : null
  /** While true, every mic close fails (bridge returns false). */
  let failClose = false
  const bridge = {
    async createStartUpPageContainer() {
      pages.push('create')
      if (pageGate) await pageGate
      return StartUpPageCreateResult.success
    },
    async rebuildPageContainer() {
      pages.push('rebuild')
      return true
    },
    async textContainerUpgrade(p: { containerID?: number; content?: string }) {
      texts.push({ id: p.containerID ?? -1, content: p.content ?? '' })
      return true
    },
    async updateImageRawData() {
      return 0
    },
    async audioControl(open: boolean, source?: unknown) {
      audio.push({ open, source })
      if (open && gate) await gate
      return open || !failClose
    },
    onEvenHubEvent(cb: (e: EvenHubEvent) => void) {
      handlers.add(cb)
      return () => handlers.delete(cb)
    },
    async shutDownPageContainer() {
      shutdowns++
      return true
    },
  }
  const emit = (e: EvenHubEvent) => {
    for (const h of [...handlers]) h(e)
  }
  const gesture = (eventType: OsEventTypeList | undefined) =>
    emit({ textEvent: { containerID: 1, containerName: 'x', eventType } } as unknown as EvenHubEvent)
  const sys = (eventType: OsEventTypeList) => emit({ sysEvent: { eventType } } as unknown as EvenHubEvent)
  const audioFrame = () => emit({ audioEvent: { audioPcm: new Uint8Array(320) } } as unknown as EvenHubEvent)
  const holdMicOpen = () => {
    gate = new Promise<void>((r) => {
      openGate = () => {
        gate = null
        r()
      }
    })
  }
  return {
    bridge: bridge as unknown as TranslateBridge,
    audio,
    pages,
    texts,
    gesture,
    emit,
    sys,
    audioFrame,
    holdMicOpen,
    releaseMicOpen: () => openGate(),
    releasePage: () => releasePage(),
    setFailClose: (v: boolean) => {
      failClose = v
    },
    shutdowns: () => shutdowns,
  }
}
