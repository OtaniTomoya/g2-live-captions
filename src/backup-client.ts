import type { z } from 'zod'
import { BackupCryptoError, openBackup, sealBackup } from './backup-cipher'
import { type BackupCommand, backupCredentialSchema, backupList } from './backup-protocol'
import type { Settings } from './config'
import { abortable } from './llm/client'
import { backupOrigin } from './providers'
import { limitedBody } from './search'

type Listing = z.infer<typeof backupList>
export class BackupFailure extends Error {
  constructor(
    readonly reason: 'access' | 'changed' | 'busy' | 'cancelled' | 'unknown' | 'transfer' | 'invalid' | 'full',
    readonly generation?: string,
  ) {
    super(reason)
  }
}
export function backupService(
  origin: string,
  apiKey: string,
  settings: Settings,
  signal: AbortSignal,
  active: () => boolean,
) {
  return transport(origin, apiKey, settings, signal, active, false)
}
function transport(
  origin: string,
  apiKey: string,
  settings: Settings,
  signal: AbortSignal,
  active: () => boolean,
  removalOnly: boolean,
) {
  let current: Listing | undefined
  let busy = false
  function check() {
    if (signal.aborted || settings.privateMode !== removalOnly || !active()) throw new BackupFailure('cancelled')
    if (!origin || origin !== backupOrigin() || !backupCredentialSchema.safeParse(apiKey).success)
      throw new BackupFailure('access')
  }
  async function run<T>(fn: () => Promise<T>) {
    if (busy) throw new BackupFailure('busy')
    busy = true
    try {
      check()
      return await fn()
    } catch (e) {
      if (e instanceof BackupFailure) throw e
      if (e instanceof BackupCryptoError) throw new BackupFailure(e.reason)
      throw new BackupFailure('invalid')
    } finally {
      busy = false
    }
  }
  async function request(cmd: BackupCommand, body?: Uint8Array<ArrayBuffer>) {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(30000)])
    const mutation = cmd.op !== 'list' && cmd.op !== 'read'
    check()
    if (removalOnly && cmd.op !== 'list' && cmd.op !== 'wipe') throw new BackupFailure('access')
    if (mutation) current = undefined
    try {
      const r = await abortable(
        fetch(origin + '/backup', {
          method: 'POST',
          headers: {
            'x-backup-key': apiKey,
            'x-backup-command': JSON.stringify(cmd),
            ...(body && { 'Content-Type': 'application/octet-stream' }),
          },
          ...(body && { body }),
          signal: limit,
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
        }),
        limit,
      )
      const expected = cmd.op === 'put' ? 201 : mutation ? 204 : 200
      if (r.status !== expected || mutation) {
        void r.body?.cancel().catch(() => {})
        if (r.status === 403) throw new BackupFailure('access')
        if (r.status === 429) throw new BackupFailure('busy')
        if (r.status === 412 || r.status === 404) {
          current = undefined
          throw new BackupFailure('changed')
        }
        if (r.status === 409) throw new BackupFailure('full')
        if (r.status !== expected) throw Error()
        check()
        return
      }
      if (!active() || limit.aborted || settings.privateMode !== removalOnly) {
        void r.body?.cancel().catch(() => {})
        throw new BackupFailure('cancelled')
      }
      const type = cmd.op === 'list' ? 'application/json' : 'application/octet-stream'
      if (r.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== type) {
        void r.body?.cancel().catch(() => {})
        throw Error()
      }
      const size = cmd.op === 'read' ? current?.generations.find((g) => g.id === cmd.id)?.size : 8192
      if (!size) throw Error()
      const data = await abortable(limitedBody(r, limit, size).arrayBuffer(), limit)
      check()
      return new Uint8Array(data)
    } catch (e) {
      if (mutation && (limit.aborted || !(e instanceof BackupFailure) || e.reason === 'cancelled'))
        throw new BackupFailure('unknown', 'id' in cmd ? cmd.id : undefined)
      check()
      if (e instanceof BackupFailure) throw e
      throw new BackupFailure('transfer')
    }
  }
  function select(revision: string, id?: string) {
    if (
      !current ||
      current.revision !== revision ||
      (id !== undefined && !current.generations.some((g) => g.id === id))
    )
      throw new BackupFailure('changed')
    return current
  }
  function cryptoOptions(secret: string) {
    if (secret.slice(5) === apiKey.slice(5)) throw new BackupFailure('invalid')
    return { origin, secret, settings, signal, active }
  }
  return {
    list: () =>
      run(async () => {
        current = undefined
        const data = await request({ op: 'list' })
        const listing = backupList.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)))
        if (listing.generations.some((row) => !Number.isFinite(new Date(row.expires).getTime())))
          throw new BackupFailure('invalid')
        check()
        current = listing
        return structuredClone(listing)
      }),
    put: (revision: string, secret: string, bytes: Uint8Array, id?: ReturnType<typeof crypto.randomUUID>) =>
      run(async () => {
        select(revision)
        const { cmd, envelope } = await sealBackup(cryptoOptions(secret), revision, bytes, id)
        await request(cmd, envelope)
        return cmd.id
      }),
    read: (revision: string, id: string, secret: string) =>
      run(async () => {
        const row = select(revision, id).generations.find((g) => g.id === id)
        if (!row) throw new BackupFailure('changed')
        const options = cryptoOptions(secret)
        const bytes = await request({ op: 'read', id, revision })
        if (!bytes) throw new BackupFailure('invalid')
        check()
        return openBackup(options, row, bytes)
      }),
    remove: (revision: string, id: string) =>
      run(async () => {
        if (!id) throw new BackupFailure('changed')
        select(revision, id)
        await request({ op: 'remove', revision, id })
      }),
    wipe: (revision: string) =>
      run(async () => {
        select(revision)
        await request({ op: 'wipe', revision })
      }),
  }
}

export function privateBackupRemoval(
  origin: string,
  apiKey: string,
  settings: Settings,
  signal: AbortSignal,
  active: () => boolean,
) {
  const eligible = () => settings.privateMode && active()
  const client = transport(origin, apiKey, settings, signal, eligible, true)
  let busy = false
  return async (confirm: (count: number) => Promise<boolean>) => {
    if (busy) throw new BackupFailure('busy')
    busy = true
    try {
      const before = await client.list()
      if (!eligible() || signal.aborted) throw new BackupFailure('cancelled')
      if (!(await confirm(before.generations.length))) return false
      await client.wipe(before.revision)
      const after = await client.list()
      if (after.generations.length || after.revision === before.revision) throw new BackupFailure('unknown')
      return true
    } finally {
      busy = false
    }
  }
}
