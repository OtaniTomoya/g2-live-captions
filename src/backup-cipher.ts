import type { z } from 'zod'
import { backupCommand, backupGeneration, backupLimit, backupRecoverySchema } from './backup-protocol'
import { readSnapshot } from './backup-snapshot'
import type { Settings } from './config'
import { abortable } from './llm/client'

const domain = 'g2-live-captions/backup/v1'
const encode = new TextEncoder()
export function newBackupSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  try {
    return (
      'g2bk_' +
      btoa(String.fromCharCode(...bytes))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .slice(0, -1)
    )
  } finally {
    bytes.fill(0)
  }
}
type Generation = z.infer<typeof backupGeneration>
type Request = { origin: string; secret: string; settings: Settings; signal: AbortSignal; active: () => boolean }
export class BackupCryptoError extends Error {
  constructor(readonly reason: 'cancelled' | 'invalid') {
    super('backup unavailable')
  }
}
async function operation<T>(
  request: Request,
  run: (check: () => void, key: (id: string) => Promise<CryptoKey>, limit: AbortSignal) => Promise<T>,
) {
  const { origin, secret, signal, settings, active } = request
  try {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    const check = () => {
      if (limit.aborted || !active() || settings.privateMode) throw new BackupCryptoError('cancelled')
    }
    check()
    if (
      !backupRecoverySchema.safeParse(secret).success ||
      !origin.startsWith('https://') ||
      new URL(origin).origin !== origin
    )
      throw Error()
    const key = async (id: string) => {
      const raw = Uint8Array.from(atob(secret.slice(5).replaceAll('-', '+').replaceAll('_', '/') + '='), (c) =>
        c.charCodeAt(0),
      )
      try {
        const root = await abortable(crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']), limit)
        check()
        return await abortable(
          crypto.subtle.deriveKey(
            { name: 'HKDF', hash: 'SHA-256', salt: encode.encode(id), info: encode.encode(domain) },
            root,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt'],
          ),
          limit,
        )
      } finally {
        raw.fill(0)
      }
    }
    const result = await run(check, key, limit)
    check()
    return result
  } catch (e) {
    throw new BackupCryptoError(signal.aborted || e instanceof BackupCryptoError ? 'cancelled' : 'invalid')
  }
}
function algorithm(origin: string, id: string, base: string, size: number, iv: Uint8Array<ArrayBuffer>) {
  return {
    name: 'AES-GCM',
    iv,
    tagLength: 128,
    additionalData: encode.encode(JSON.stringify([domain, origin, id, base, size])),
  }
}
export function sealBackup(request: Request, revision: string, bytes: Uint8Array, id = crypto.randomUUID()) {
  const { origin, settings } = request
  return operation(request, async (check, key, limit) => {
    if (bytes.length > backupLimit) throw Error()
    const cmd = backupCommand.parse({ op: 'put', id, revision, size: bytes.length + 28 })
    if (cmd.op !== 'put') throw Error()
    const plain = new Uint8Array(bytes)
    try {
      readSnapshot(plain, settings)
      check()
      const aes = await key(cmd.id)
      check()
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const body = await abortable(
        crypto.subtle.encrypt(algorithm(origin, cmd.id, cmd.revision, cmd.size, iv), aes, plain),
        limit,
      )
      const envelope = new Uint8Array(cmd.size)
      envelope.set(iv)
      envelope.set(new Uint8Array(body), 12)
      return { cmd, envelope }
    } finally {
      plain.fill(0)
    }
  })
}
export function openBackup(request: Request, generation: Generation, bytes: Uint8Array) {
  const { origin, settings } = request
  return operation(request, async (check, key, limit) => {
    const { id, base, size } = backupGeneration.parse(generation)
    if (bytes.length !== size) throw Error()
    const copy = new Uint8Array(bytes)
    const aes = await key(id)
    check()
    const data = await abortable(
      crypto.subtle.decrypt(algorithm(origin, id, base, size, copy.subarray(0, 12)), aes, copy.subarray(12)),
      limit,
    )
    const plain = new Uint8Array(data)
    try {
      check()
      const { createdAt, counts } = readSnapshot(plain, settings)
      return { bytes: plain, createdAt, counts }
    } catch (e) {
      plain.fill(0)
      throw e
    }
  })
}
