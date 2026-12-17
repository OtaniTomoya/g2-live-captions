import { liveQuery } from 'dexie'
import type { AppDB } from '../db'
import type { LocalRequest } from './local-audio'
import { modelFiles, revision, verifyFile } from './model'
import { type PcmFrame, STT_REASON, type SttEngine, type SttEvent, type SttTail, type SttText } from './types'

async function readModel(db: AppDB, signal: AbortSignal) {
  const rows = await db.transaction('r', db.speechModel, db.speechFiles, db.deletion, async () => {
    if ((await db.speechModel.get('state'))?.revision !== revision || (await db.deletion.get('all'))) throw new Error()
    return db.speechFiles.bulkGet(modelFiles.map((f) => f.path))
  })
  const files: Record<string, ArrayBuffer> = {}
  for (const [index, file] of modelFiles.entries()) {
    signal.throwIfAborted()
    const row = rows[index]
    if (!row) throw new Error()
    await verifyFile(file, row.bytes)
    files[file.path] = row.bytes
  }
  return files
}

export class LocalStt implements SttEngine {
  private job: AbortController | null = null
  private worker: Worker | null = null
  private queue: PcmFrame[] = []
  private samples = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private deadline = 0
  private busy = true
  private drain:
    | undefined
    | {
        result: Promise<SttTail | undefined>
        resolve: (lines?: SttTail) => void
        lines: SttText[]
        sent: boolean
        timer: ReturnType<typeof setTimeout>
        deadline: number
      }
  droppedFrames = 0
  constructor(
    private db: AppDB,
    private emit: (event: SttEvent) => void,
    private language = 'ja',
    private probe = false,
  ) {}
  private clear(lines?: SttText[]) {
    if (this.drain) {
      clearTimeout(this.drain.timer)
      this.drain.resolve(
        lines
          ? { lines, incomplete: false }
          : this.drain.lines.length
            ? { lines: this.drain.lines, incomplete: true }
            : undefined,
      )
      this.drain = undefined
    }
    this.job?.abort()
    this.job = null
    this.worker?.terminate()
    this.worker = null
    clearTimeout(this.timer)
    this.queue = []
    this.samples = 0
    this.busy = true
  }
  private fail() {
    this.droppedFrames += this.queue.length
    this.clear()
    this.emit({ type: 'status', status: { kind: 'error', reason: STT_REASON.local } })
  }
  private arm() {
    clearTimeout(this.timer)
    this.deadline = Date.now() + 30000
    this.timer = setTimeout(() => this.fail(), 30000)
  }
  async start() {
    this.clear()
    const job = new AbortController()
    this.job = job
    this.emit({ type: 'status', status: { kind: 'connecting' } })
    if (job.signal.aborted) return
    this.arm()
    const active = () => this.job === job
    const fail = () => {
      if (active()) this.fail()
    }
    const installed = () =>
      this.db
        .transaction(
          'r',
          this.db.speechModel,
          this.db.deletion,
          async () =>
            (await this.db.speechModel.get('state'))?.revision === revision && !(await this.db.deletion.get('all')),
        )
        .catch(() => false)
    const sub = liveQuery(installed).subscribe({
      next: (ok) => {
        if (!ok) fail()
      },
      error: fail,
    })
    job.signal.addEventListener('abort', () => sub.unsubscribe(), { once: true })
    void readModel(this.db, job.signal)
      .then((files) => {
        if (!active()) return
        const worker = new Worker(new URL('./local-worker.ts', import.meta.url), { type: 'module' })
        this.worker = worker
        worker.onerror = (e) => {
          e.preventDefault()
          fail()
        }
        worker.onmessageerror = fail
        let loading = true
        worker.onmessage = async ({ data }: MessageEvent<SttText[] | null>) => {
          if (!active()) return
          if (!Array.isArray(data) || Date.now() >= Math.min(this.deadline, this.drain?.deadline ?? Infinity))
            return fail()
          if (loading || data.length) {
            const ok = await installed()
            if (!active()) return
            if (!ok || Date.now() >= Math.min(this.deadline, this.drain?.deadline ?? Infinity)) return fail()
          }
          clearTimeout(this.timer)
          if (this.drain) {
            if (!loading) this.drain.lines.push(...data)
            loading = false
            if (this.drain.sent) return this.clear(this.drain.lines)
          } else if (loading) {
            loading = false
            this.emit({ type: 'status', status: { kind: 'listening' } })
          } else {
            this.emit({ type: 'results', isFinal: true, hasSpeech: data.length > 0 })
            for (const line of data) {
              if (!active()) return
              this.emit({ ...line, type: 'final' })
              if (!active()) return
              this.emit({ type: 'utteranceEnd', at: line.endMs })
            }
          }
          if (!active()) return
          this.busy = false
          this.pump()
        }
        worker.postMessage(
          { files, language: this.language, probe: this.probe } satisfies LocalRequest,
          Object.values(files),
        )
      })
      .catch(fail)
  }
  finish(): Promise<SttTail | undefined> {
    if (!this.job) return Promise.resolve(undefined)
    if (this.drain) return this.drain.result
    let settle!: (lines?: SttTail) => void
    const result = new Promise<SttTail | undefined>((resolve) => {
      settle = resolve
    })
    this.drain = {
      resolve: settle,
      lines: [],
      sent: false,
      deadline: Date.now() + 30000,
      timer: setTimeout(() => this.fail(), 30000),
      result,
    }
    this.pump()
    return result
  }
  push(frame: PcmFrame) {
    if (!this.job || this.drain || !frame.samples.length) return
    if (this.samples + frame.samples.length > 480000 || this.queue.length >= 3000) {
      this.droppedFrames++
      this.fail()
      return
    }
    const { speaker, at, searchEpoch, translationEpoch } = frame
    this.queue.push({
      speaker,
      at,
      ...(searchEpoch !== undefined && { searchEpoch }),
      ...(translationEpoch !== undefined && { translationEpoch }),
      samples: new Int16Array(frame.samples),
    })
    this.samples += frame.samples.length
    this.pump()
  }
  private pump() {
    if (this.busy || !this.worker || (!this.queue.length && !this.drain)) return
    const behind = this.samples >= 16000
    const frames: PcmFrame[] = []
    let n = 0
    while (this.queue.length && n < 4096) {
      const frame = this.queue.shift()
      if (!frame) break
      frames.push(frame)
      n += frame.samples.length
    }
    const finish = this.drain && !frames.length
    if (this.drain && finish) this.drain.sent = true
    this.samples -= n
    this.busy = true
    this.arm()
    try {
      this.worker.postMessage(
        { frames, behind, ...(finish && { finish: true }) } satisfies LocalRequest,
        frames.map((f) => f.samples.buffer as ArrayBuffer),
      )
    } catch {
      this.fail()
    }
  }
  restart() {
    return this.start()
  }
  async stop() {
    this.clear()
  }
}

export function checkLocal(db: AppDB, signal: AbortSignal) {
  return new Promise<number>((resolve, reject) => {
    const now = performance.now()
    const engine = new LocalStt(
      db,
      (e) => {
        if (e.type !== 'status' || e.status.kind === 'connecting') return
        if (e.status.kind === 'listening') resolve(Math.round(performance.now() - now))
        else reject(new Error())
        cleanup()
      },
      'ja',
      true,
    )
    function cleanup() {
      signal.removeEventListener('abort', abort)
      void engine.stop()
    }
    function abort() {
      cleanup()
      reject(signal.reason)
    }
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    void engine.start().catch(() => {
      cleanup()
      reject(new Error())
    })
  })
}
