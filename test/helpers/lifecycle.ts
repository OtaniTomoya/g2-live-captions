import {
  type EvenHubEvent,
  evenHubEventFromJson,
  ImageRawDataUpdateResult,
  type OsEventTypeList,
  StartUpPageCreateResult,
} from '@evenrealities/even_hub_sdk'
import { newLlmRecord, parseSettings, type SttRecord } from '../../src/config'
import type { SessionRow } from '../../src/db'
import type { SessionBridge } from '../../src/lifecycle/controller'
import { createLlmTransport, type LlmCall, LlmError, type LlmFailure, type LlmTransport } from '../../src/llm/client'
import type { PcmFrame, SttEngine, SttEvent, SttStatus } from '../../src/stt/types'

/** Fakes for the lifecycle controller: bridge (lens + mic + events), STT engine, LLM transport. */

/** Exercise the SDK and transport with a partial answer followed by explicit truncation. */
export function interruptedStream(apiStyle: 'chat' | 'responses') {
  const base = newLlmRecord('openai', 'test')
  const record = {
    ...base,
    apiStyle,
    model: 'test',
    endpoint: { ...base.endpoint, apiKey: 'test-only', keyOrigin: new URL(base.endpoint.baseUrl).origin },
  }
  const settings = { ...parseSettings(''), activeLlmId: base.id, llmProviders: [record] }
  const events =
    apiStyle === 'chat'
      ? [
          { choices: [{ index: 0, delta: { content: '途中' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
        ]
      : [
          { type: 'response.output_text.delta', delta: '途中' },
          {
            type: 'response.incomplete',
            response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
          },
        ]
  let calls = 0
  const { stream } = createLlmTransport(() => settings, {
    fetch: async () => {
      calls++
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  return { stream, calls: () => calls }
}

export const session = (id: string): SessionRow => ({
  id,
  modeId: 'conversation',
  modeName: '会話',
  startedAt: 0,
  endedAt: null,
  lastActiveAt: 0,
  state: {
    cueState: 'on',
    cuePausedUntil: null,
    summary: '',
    summarizedThrough: 0,
    recordingDesired: true,
    lastRecapAt: null,
    prepNote: '',
  },
  gaps: [],
  llmCalls: 0,
  costUsd: 0,
})

export class FakeStt implements SttEngine {
  started = 0
  stopped = 0
  restarted = 0
  pushed: PcmFrame[] = []
  constructor(
    readonly record: SttRecord,
    readonly emit: (e: SttEvent) => void,
  ) {}
  get droppedFrames() {
    return 0
  }
  async start() {
    this.started++
    this.emit({ type: 'status', status: { kind: 'listening' } })
  }
  async restart() {
    this.restarted++
    this.emit({ type: 'status', status: { kind: 'listening' } })
  }
  async stop() {
    this.stopped++
  }
  push(f: PcmFrame) {
    this.pushed.push(f)
  }
  partial(text: string, speaker: 'self' | 'other' = 'other') {
    this.emit({ type: 'partial', text, speaker, startMs: Date.now(), endMs: Date.now() })
  }
  final(text: string, speaker: 'self' | 'other' = 'other') {
    this.emit({ type: 'final', text, speaker, startMs: Date.now(), endMs: Date.now() })
  }
  utteranceEnd() {
    this.emit({ type: 'utteranceEnd', at: Date.now() })
  }
  status(status: SttStatus) {
    this.emit({ type: 'status', status })
  }
}

type Reply = string | LlmError | Promise<string>

export class StubTransport implements LlmTransport {
  calls: LlmCall[] = []
  pre: LlmFailure | null = null
  replies: Reply[] = []
  fallback: Reply = '{"cue":null}'
  preflight(): LlmFailure | null {
    return this.pre
  }
  private next(): Promise<string> {
    const r = this.replies.length ? (this.replies.shift() as Reply) : this.fallback
    return r instanceof LlmError ? Promise.reject(r) : Promise.resolve(r)
  }
  async complete(call: LlmCall, _signal: AbortSignal) {
    this.calls.push(call)
    return this.next()
  }
  async stream(call: LlmCall, _signal: AbortSignal, onText: (t: string) => void) {
    this.calls.push(call)
    const r = await this.next()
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
  let gate: Promise<void> | null = null
  let openGate = () => {}
  let releasePage = () => {}
  const pageGate = o.holdPage ? new Promise<void>((r) => (releasePage = r)) : null
  let failClose = false
  let failOpen = false
  type Page = { textObject?: { containerID?: number; content?: string }[] }
  /** Page create/rebuild carries the full text of every container. */
  const record = (p: Page) => {
    for (const t of p.textObject ?? []) texts.push({ id: t.containerID ?? -1, content: t.content ?? '' })
  }
  const bridge = {
    async createStartUpPageContainer(p: Page) {
      pages.push('create')
      record(p)
      if (pageGate) await pageGate
      return StartUpPageCreateResult.success
    },
    async rebuildPageContainer(p: Page) {
      pages.push('rebuild')
      record(p)
      return true
    },
    async textContainerUpgrade(p: { containerID?: number; content?: string }) {
      texts.push({ id: p.containerID ?? -1, content: p.content ?? '' })
      return true
    },
    async updateImageRawData() {
      return ImageRawDataUpdateResult.success
    },
    async audioControl(open: boolean, source?: unknown) {
      audio.push({ open, source })
      if (open && gate) await gate
      return open ? !failOpen : !failClose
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
  /** A frame at speech level (16-bit LE square wave, ~0.25 FS). */
  const loudFrame = () => {
    const pcm = new Uint8Array(320)
    for (let i = 0; i < pcm.length; i += 2) pcm[i + 1] = i % 4 === 0 ? 0x20 : 0xe0
    emit({ audioEvent: { audioPcm: pcm } } as unknown as EvenHubEvent)
  }
  return {
    bridge: bridge as unknown as SessionBridge,
    audio,
    pages,
    texts,
    gesture,
    emit,
    list: (fields: Record<string, unknown>) => emit(evenHubEventFromJson(['list_event', fields])),
    sys,
    audioFrame,
    loudFrame,
    /** Lens text written so far (all containers). */
    lensText: () => texts.map((t) => t.content).join('\n'),
    holdMicOpen: () => {
      gate = new Promise<void>((r) => {
        openGate = () => {
          gate = null
          r()
        }
      })
    },
    releaseMicOpen: () => openGate(),
    releasePage: () => releasePage(),
    setFailClose: (v: boolean) => {
      failClose = v
    },
    setFailOpen: (v: boolean) => {
      failOpen = v
    },
    shutdowns: () => shutdowns,
  }
}
