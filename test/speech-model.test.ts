import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppDB, deleteAllData } from '../src/db'
import { isAllowedOrigin, MODEL_ORIGINS } from '../src/providers'
import {
  DeliveryError,
  installModel,
  modelBytes,
  modelFiles,
  removeModel,
  revision,
  SpaceError,
} from '../src/stt/model'

const original = modelFiles.map((file) => ({ ...file }))
let db: AppDB
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.open()
  // Same seven paths, each holding SHA-256 fixture "abc".
  for (const file of modelFiles)
    Object.assign(file, { size: 3, digest: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' })
})
afterEach(async () => {
  for (const [i, f] of modelFiles.entries()) Object.assign(f, original[i])
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await db.delete()
})
function asset(data = 'abc', origin: string = MODEL_ORIGINS[1]) {
  return Object.defineProperty(new Response(data), 'url', { value: origin + '/model' })
}
const install = (signal = new AbortController().signal) => installModel(db, signal, () => {})
it('pins exact files, makes only anonymous requests and removes every byte', async () => {
  expect(modelBytes).toBe(43613734)
  for (const origin of MODEL_ORIGINS)
    for (const kind of ['stt', 'llm'] as const) expect(isAllowedOrigin(origin, kind)).toBe(false)
  const get = vi.fn(async () => {
    expect(Dexie.currentTransaction?.storeNames).toEqual(expect.arrayContaining(['speechModel', 'deletion']))
    return asset()
  })
  vi.stubGlobal('fetch', get)
  await install()
  expect(get).toHaveBeenCalledTimes(7)
  for (const f of original)
    expect(get).toHaveBeenCalledWith(
      'https://huggingface.co/onnx-community/whisper-tiny/resolve/' + revision + '/' + f.path,
      { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: expect.any(AbortSignal) },
    )
  expect(await db.speechModel.get('state')).toEqual({ id: 'state', revision })
  expect(await db.speechFiles.count()).toBe(7)
  await removeModel(db)
  expect(await db.speechFiles.count()).toBe(0)
  expect(await db.speechModel.count()).toBe(0)
})
it.each(['short', 'long', 'digest', 'origin', 'write'])(
  'preserves the previous model after a late %s failure',
  async (kind) => {
    await db.speechModel.put({ id: 'state', revision: 'old' })
    await db.speechFiles.put({ path: 'old', bytes: new ArrayBuffer(1) })
    let i = 0
    vi.stubGlobal('fetch', async () =>
      ++i < 7
        ? asset()
        : asset(
            kind === 'short' ? 'ab' : kind === 'long' ? 'abcd' : kind === 'digest' ? 'xyz' : 'abc',
            kind === 'origin' ? 'https://huggingface.co.invalid' : MODEL_ORIGINS[0],
          ),
    )
    if (kind === 'write') vi.spyOn(db.speechFiles, 'bulkPut').mockRejectedValueOnce(new Error())
    await expect(install()).rejects.toThrow(kind === 'write' ? Error : DeliveryError)
    expect(i).toBe(7)
    expect((await db.speechModel.get('state'))?.revision).toBe('old')
    expect(await db.speechFiles.toCollection().primaryKeys()).toEqual(['old'])
  },
)
it.each(['erase', 'remove', 'newer', 'abort'])('does not restore files after %s', async (kind) => {
  let resolve!: (response: Response) => void
  const gate = new Promise<Response>((done) => {
    resolve = done
  })
  const get = vi.fn(async (_url: string, _opts: RequestInit) => asset()).mockReturnValueOnce(gate)
  vi.stubGlobal('fetch', get)
  const job = new AbortController()
  const first = expect(install(job.signal)).rejects.toThrow()
  await vi.waitFor(() => expect(get).toHaveBeenCalled())
  if (kind === 'erase') await deleteAllData(db)
  if (kind === 'remove') await removeModel(db)
  if (kind === 'abort') job.abort()
  if (kind === 'newer') {
    get.mockResolvedValueOnce(asset('bad'))
    await expect(install()).rejects.toThrow()
  }
  await vi.waitFor(() => expect(get.mock.calls[0]?.[1].signal?.aborted).toBe(true))
  resolve(asset())
  await first
  expect(get).toHaveBeenCalledTimes(kind === 'newer' ? 2 : 1)
  expect(await db.speechFiles.count()).toBe(0)
})
it('rejects insufficient space before downloading', async () => {
  const get = vi.fn()
  vi.stubGlobal('fetch', get)
  vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 2 * modelBytes, usage: 1 }) } })
  await expect(install()).rejects.toThrow(SpaceError)
  expect(get).not.toHaveBeenCalled()
})

it('rolls back a late transaction abort and can install after reopening', async () => {
  vi.stubGlobal('fetch', async () => asset())
  const save = db.speechModel.put.bind(db.speechModel)
  const spy = vi.spyOn(db.speechModel, 'put').mockImplementation((row) =>
    save(row).then((key) => {
      if (!row.request) Dexie.currentTransaction?.abort()
      return key
    }),
  )
  await expect(install()).rejects.toThrow()
  spy.mockRestore()
  db.close()
  await db.open()
  expect(await db.speechFiles.count()).toBe(0)
  await install()
  expect(await db.speechFiles.count()).toBe(7)
})

it('cancels a dispatched request when its read transaction aborts', async () => {
  const get = vi.fn((_path: string, options: RequestInit) => {
    Dexie.currentTransaction?.abort()
    return new Promise<Response>((_, reject) => options.signal?.addEventListener('abort', () => reject(new Error())))
  })
  vi.stubGlobal('fetch', get)
  await expect(install()).rejects.toThrow(DeliveryError)
  expect(get.mock.calls[0]?.[1].signal?.aborted).toBe(true)
})
