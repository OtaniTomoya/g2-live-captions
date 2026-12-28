import { liveQuery } from 'dexie'
import type { AppDB } from '../db'
import { abortable } from '../llm/client'
import { MODEL_ORIGINS } from '../providers'
import { limitedBody } from '../search'

export const revision = 'ff4177021cc41f7db950912b73ea4fdf7d01d8e7'
const base = MODEL_ORIGINS[0] + '/onnx-community/whisper-tiny/resolve/' + revision + '/'
export const modelFiles = [
  { path: 'config.json', size: 2243, digest: '46aeea0a406afbeb563fc8e59ca10609203df4299af6a83f73752fef369efd2d' },
  {
    path: 'generation_config.json',
    size: 3772,
    digest: 'f5c67e5a4f7102f8cb4d058bc95da276bbc19eeec997267c3bb0f25ef68facd1',
  },
  {
    path: 'preprocessor_config.json',
    size: 339,
    digest: 'a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d',
  },
  { path: 'tokenizer.json', size: 2480466, digest: '27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566' },
  {
    path: 'tokenizer_config.json',
    size: 282683,
    digest: '2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce',
  },
  {
    path: 'onnx/encoder_model_quantized.onnx',
    size: 10124990,
    digest: '2af4a414ca47aa30f61246017e5fe82b0a8d229281d1255ba666a2a7f6b84d19',
  },
  {
    path: 'onnx/decoder_model_merged_quantized.onnx',
    size: 30719241,
    digest: '25e807a962b6349356d0ea5d0dfe530b7e5bf0e2a484aeca0359d03143faddd3',
  },
] as const
export const modelBytes = modelFiles.reduce((n, f) => n + f.size, 0)
export const voiceRevision = '129ece22dcf46cd9e0de64ca9807e65dde116786'
export const voiceFile = {
  path: 'wespeaker-resnet34-fbank.onnx',
  size: 27440182,
  digest: 'd5b3d5150e5974b7ff7676637f2c4c310aba53c239091e36e546bf6e022fb8c0',
}
export function modelStore(db: AppDB, voice: boolean) {
  return voice
    ? {
        state: db.voiceModel,
        files: db.voiceFiles,
        revision: voiceRevision,
        manifest: [voiceFile],
        base: MODEL_ORIGINS[0] + '/arnoldatse/volutora-sound-models/resolve/' + voiceRevision + '/',
      }
    : { state: db.speechModel, files: db.speechFiles, revision, manifest: modelFiles, base }
}
export class SpaceError extends Error {}
export class DeliveryError extends Error {}

export async function verifyFile(file: typeof voiceFile, bytes: ArrayBuffer) {
  if (bytes.byteLength !== file.size) throw new DeliveryError()
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  if (!hash.every((v, i) => v === Number.parseInt(file.digest.slice(2 * i, 2 * i + 2), 16)) || hash.length !== 32)
    throw new DeliveryError()
}

export async function removeModel(db: AppDB, voice = false) {
  const { state, files } = modelStore(db, voice)
  await db.transaction('rw', [state, files, ...(voice ? [db.voices] : [])], async () => {
    if (voice) await db.voices.clear()
    await state.clear()
    await files.clear()
  })
}

export async function checkSpace(signal: AbortSignal, voice = false) {
  const space = await abortable(
    globalThis.navigator?.storage?.estimate?.().catch(() => undefined) ?? Promise.resolve(undefined),
    signal,
  )
  if (
    space?.quota !== undefined &&
    space.usage !== undefined &&
    space.quota - space.usage < 2 * (voice ? voiceFile.size : modelBytes)
  )
    throw new SpaceError()
}
export async function installModel(db: AppDB, lifetime: AbortSignal, progress: (count: number) => void, voice = false) {
  const { state, files, revision, manifest, base } = modelStore(db, voice)
  const stale = new AbortController()
  const signal = AbortSignal.any([lifetime, stale.signal, AbortSignal.timeout(300000)])
  signal.throwIfAborted()
  if (!crypto.subtle) throw new DeliveryError()
  const request = crypto.randomUUID()
  await db.transaction('rw', state, db.deletion, async () => {
    if (await db.deletion.get('all')) throw new Error()
    const current = await state.get('state')
    signal.throwIfAborted()
    await state.put({ ...current, id: 'state', request })
  })
  const invalidate = () => stale.abort()
  const current = async () => (await state.get('state'))?.request === request && !(await db.deletion.get('all'))
  const watch = liveQuery(() => current().catch(() => false)).subscribe({
    next: (ok) => {
      if (!ok) invalidate()
    },
    error: invalidate,
  })
  const rows: { path: string; bytes: ArrayBuffer }[] = []
  try {
    await checkSpace(signal, voice)
    for (const file of manifest) {
      // Serialize dispatch with removal and full erase, without holding the transaction over the network.
      const { reply } = await db.transaction('r', state, db.deletion, async () => {
        if (!(await current())) invalidate()
        signal.throwIfAborted()
        const reply = fetch(base + file.path, {
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
          signal,
        }).catch(() => null)
        return { reply }
      })
      const response = await abortable(reply, signal)
      if (!response) throw new DeliveryError()
      if (response.status !== 200 || !MODEL_ORIGINS.some((origin) => response.url.startsWith(origin + '/'))) {
        void response.body?.cancel().catch(() => {})
        throw new DeliveryError()
      }
      const bytes = await abortable(limitedBody(response, signal, file.size).arrayBuffer(), signal)
      await abortable(verifyFile(file, bytes), signal)
      rows.push({ path: file.path, bytes })
      progress(rows.length)
    }
  } catch (e) {
    if (e instanceof SpaceError) throw e
    signal.throwIfAborted()
    // A read transaction can abort after dispatch but before handing back the response promise.
    invalidate()
    throw new DeliveryError()
  } finally {
    watch.unsubscribe()
  }
  await db.transaction('rw', [state, files, db.deletion, ...(voice ? [db.voices] : [])], async () => {
    if (voice) await db.voices.filter((row) => row.revision !== revision).delete()
    if (!(await current())) invalidate()
    signal.throwIfAborted()
    await files.clear()
    await files.bulkPut(rows)
    await state.put({ id: 'state', revision, ...(voice && { generation: request }) })
    signal.throwIfAborted()
  })
}
