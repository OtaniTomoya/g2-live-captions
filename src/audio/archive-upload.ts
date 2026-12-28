import { blockSamples, recoverySecret, samplesPerHour } from '../archive-protocol'
import type { AppDB } from '../db'
import { abortable } from '../llm/client'
import { intervalCipher } from './archive-cipher'
import { ArchiveFailure, type ArchiveService, audioService } from './archive-client'
import { committedAudio, type LocalRecording } from './archive-source'

export type ArchiveGrant = {
  service: ArchiveService
  secret: string
  group: string
  revision: string
  days: number
  signal: AbortSignal
  active: () => boolean
}
export type UploadOutcome = 'empty' | 'complete' | 'interrupted' | 'failed'

export function uploadRecording(db: AppDB, source: Omit<LocalRecording, 'interval'>, grant: ArchiveGrant) {
  const localInterval = crypto.randomUUID()
  const localIds = [source.sessionId.toLowerCase(), localInterval]
  const { secret, group, revision, days, active } = grant
  const service = { ...grant.service }
  const controller = new AbortController()
  const signal = AbortSignal.any([grant.signal, controller.signal])
  const api = audioService(service, signal, active)
  const read = committedAudio(db, { ...source, interval: localInterval }, signal, { group, origin: service.origin })
  let available = 0
  let ending = false
  let wake: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let retried = false
  let settled = false
  function requireConsent() {
    signal.throwIfAborted()
    if (!active()) throw new ArchiveFailure('cancelled')
  }
  async function write(...args: Parameters<typeof api.write>) {
    const send = async () => {
      requireConsent()
      await read(args[0].seq, args[0].op === 'seal', true)
      await api.write(...args)
    }
    try {
      await send()
    } catch (error) {
      if (retried || !(error instanceof ArchiveFailure) || error.reason !== 'transfer') throw error
      retried = true
      await send()
    }
  }
  async function waitFor(seq: number) {
    if (seq === available && !ending)
      await abortable(
        new Promise<void>((resolve) => {
          wake = resolve
        }),
        signal,
      )
    requireConsent()
    return seq < available
  }
  async function run(): Promise<UploadOutcome> {
    if (!(await waitFor(0))) return 'empty'
    if (localIds.includes(group.toLowerCase()) || localIds.includes(revision.toLowerCase())) return 'failed'
    if (!recoverySecret.safeParse(secret).success || secret.slice(5) === service.apiKey.slice(5)) return 'failed'
    let interval = ''
    let cipher: Awaited<ReturnType<typeof intervalCipher>> | undefined
    let seq = 0
    let total = 0
    do {
      const { block } = await read(seq)
      if (!block || total !== seq * blockSamples) throw Error()
      if (!cipher) {
        interval = await api.open(revision, group, days)
        requireConsent()
        if (localIds.includes(interval)) return 'failed'
        cipher = await intervalCipher(secret, group, interval, signal)
      }
      const bytes = await cipher.block(seq, block)
      await write({ op: 'append', interval, seq, samples: block.pcm.length }, bytes)
      total += block.pcm.length
      seq++
    } while (await waitFor(seq))
    if ((await read(seq, true)).total !== total) throw Error()
    const seal = await cipher.seal(seq, total)
    await write({ op: 'seal', interval, seq }, seal)
    requireConsent()
    return 'complete'
  }
  const done = run()
    .catch(
      (e): UploadOutcome =>
        signal.aborted || (e instanceof ArchiveFailure && e.reason === 'cancelled') ? 'interrupted' : 'failed',
    )
    .finally(() => {
      settled = true
      clearTimeout(timer)
      wake = undefined
    })
  function beginDrain() {
    if (!settled && timer === undefined) timer = setTimeout(() => controller.abort(), 20000)
  }
  return {
    localInterval,
    beginDrain,
    done,
    committed() {
      if (ending || settled) return
      if (++available > samplesPerHour / blockSamples) controller.abort()
      wake?.()
      wake = undefined
    },
    finish() {
      if (!ending && !settled) {
        ending = true
        beginDrain()
        wake?.()
        wake = undefined
      }
      return done
    },
    cancel() {
      controller.abort()
    },
  }
}
