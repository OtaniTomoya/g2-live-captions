import { z } from 'zod'
import {
  type ArchiveCommand,
  archiveCommand,
  archiveCredential,
  archiveId,
  archiveIndex,
  archiveRow,
  blockSamples,
  maxIntervals,
  samplesPerHour,
  sealedBytes,
} from '../archive-protocol'
import { abortable } from '../llm/client'
import { archiveOrigin } from '../providers'
import { limitedBody } from '../search'
import { intervalCipher, verifiedWrite } from './archive-cipher'

export type ArchiveService = { origin: string; apiKey: string }
const opened = z.strictObject({ interval: archiveId })
const consistent = (intervals: z.infer<typeof archiveIndex>['intervals']) => {
  const ids = new Set<string>()
  const groups = new Map<string, { samples: number; count: number }>()
  let total = 0
  for (const r of intervals) {
    const g = groups.get(r.group) ?? { samples: 0, count: 0 }
    g.samples += r.samples
    g.count++
    total += r.samples
    if (
      ids.has(r.interval) ||
      g.count > 120 ||
      g.samples > samplesPerHour ||
      r.blocks !== Math.ceil(r.samples / blockSamples) ||
      (!r.blocks && r.complete) ||
      r.expires <= r.created ||
      r.expires - r.created > 30 * 86400000
    )
      return false
    ids.add(r.interval)
    groups.set(r.group, g)
  }
  return total <= samplesPerHour * 2
}
const index = archiveIndex.refine(({ intervals }) => consistent(intervals))
export type RemoteInterval = z.infer<typeof index>['intervals'][number]
export class ArchiveFailure extends Error {
  constructor(
    readonly reason:
      | 'access'
      | 'missing'
      | 'conflict'
      | 'changed'
      | 'busy'
      | 'transfer'
      | 'invalid'
      | 'cancelled'
      | 'decrypt',
  ) {
    super(reason)
  }
}
export function audioService(service: ArchiveService, signal: AbortSignal, active: () => boolean) {
  const { origin, apiKey } = service
  function check() {
    if (signal.aborted || !active()) throw new ArchiveFailure('cancelled')
    if (!origin || origin !== archiveOrigin() || !archiveCredential.safeParse(apiKey).success)
      throw new ArchiveFailure('access')
  }
  async function request(cmd: ArchiveCommand, body?: Uint8Array<ArrayBuffer>) {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    try {
      check()
      const command = archiveCommand.parse(cmd)
      const op = command.op
      if (command.op === 'append' || command.op === 'seal') {
        const n = command.op === 'append' ? command.samples : 0
        if (!body || body.length !== sealedBytes(n)) throw new ArchiveFailure('invalid')
      } else if (body) throw new ArchiveFailure('invalid')
      const r = await abortable(
        fetch(origin + '/audio', {
          method: 'POST',
          headers: {
            'x-archive-key': apiKey,
            'x-archive-command': JSON.stringify(command),
            ...(body && { 'Content-Type': 'application/octet-stream' }),
          },
          ...(body && { body }),
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
          signal: limit,
        }),
        limit,
      )
      const status = op === 'list' || op === 'read' ? 200 : op === 'open' ? 201 : 204
      if (r.status !== status || status === 204 || !active() || signal.aborted) {
        void r.body?.cancel().catch(() => {})
        check()
        if (r.status !== status) {
          const reasons = { 403: 'access', 404: 'missing', 409: 'conflict', 412: 'changed', 429: 'busy' } as const
          throw new ArchiveFailure(
            reasons[r.status as keyof typeof reasons] ?? (r.status >= 500 ? 'transfer' : 'invalid'),
          )
        }
        return new ArrayBuffer(0)
      }
      if (
        r.headers.get('content-type')?.split(';')[0] !==
        (op === 'read' ? 'application/octet-stream' : 'application/json')
      ) {
        void r.body?.cancel().catch(() => {})
        throw new ArchiveFailure('invalid')
      }
      const cap = op === 'read' ? sealedBytes(blockSamples) : op === 'list' ? maxIntervals * 320 : 128
      const bytes = await abortable(limitedBody(r, limit, cap).arrayBuffer(), limit)
      check()
      return bytes
    } catch (error) {
      if (signal.aborted) throw new ArchiveFailure('cancelled')
      if (error instanceof ArchiveFailure) throw error
      throw new ArchiveFailure('transfer')
    }
  }
  function parse<T>(schema: z.ZodType<T>, data: ArrayBuffer) {
    try {
      return schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)))
    } catch {
      throw new ArchiveFailure('invalid')
    }
  }
  return {
    async list() {
      return parse(index, await request({ op: 'list' }))
    },
    async open(revision: string, group: string, days: number) {
      return parse(opened, await request({ op: 'open', revision, group, days })).interval
    },
    async remove(revision: string, group: string) {
      await request({ op: 'remove', revision, group })
    },
    async wipe(revision: string) {
      await request({ op: 'wipe', revision })
    },
    async write(command: Extract<ArchiveCommand, { op: 'append' | 'seal' }>, bytes: Uint8Array<ArrayBuffer>) {
      const parsed = archiveCommand.safeParse(command)
      if (!parsed.success || !bytes || !(parsed.data.op === 'append' || parsed.data.op === 'seal'))
        throw new ArchiveFailure('invalid')
      const item = verifiedWrite(parsed.data, bytes)
      if (!item) throw new ArchiveFailure('invalid')
      await request(item.command, item.bytes)
    },
    async reader(record: RemoteInterval, secret: string) {
      const result = archiveRow.safeParse(record)
      if (!result.success || !consistent([result.data])) throw new ArchiveFailure('invalid')
      const row = result.data
      check()
      const cipher = await intervalCipher(secret, row.group, row.interval, signal).catch(() => {
        check()
        throw new ArchiveFailure('decrypt')
      })
      const read = (seq: number) => request({ op: 'read', interval: row.interval, seq })
      if (row.complete) {
        const seal = await read(row.blocks)
        await cipher.verify(row.blocks, row.samples, seal).catch(() => {
          check()
          throw new ArchiveFailure('decrypt')
        })
      }
      check()
      return async (seq: number) => {
        if (!Number.isSafeInteger(seq) || seq < 0 || seq >= row.blocks) throw new ArchiveFailure('invalid')
        const bytes = await read(seq)
        const n = Math.min(blockSamples, row.samples - seq * blockSamples)
        const block = await cipher.read(seq, n, bytes).catch(() => {
          check()
          throw new ArchiveFailure('decrypt')
        })
        check()
        return block
      }
    },
  }
}
