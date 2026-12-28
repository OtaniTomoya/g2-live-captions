import { liveQuery } from 'dexie'
import type { AppDB } from '../db'
import { abortable } from '../llm/client'
import { verifyFile, voiceFile, voiceRevision } from './model'

export async function checkVoice(db: AppDB, lifetime: AbortSignal) {
  const stale = new AbortController()
  const signal = AbortSignal.any([lifetime, stale.signal, AbortSignal.timeout(30000)])
  signal.throwIfAborted()
  const { generation, bytes } = await abortable(
    db.transaction('r', db.voiceFiles, db.voiceModel, db.deletion, async () => {
      const state = await db.voiceModel.get('state')
      if (!state?.generation || state.revision !== voiceRevision || (await db.deletion.get('all'))) throw new Error()
      const file = await db.voiceFiles.get(voiceFile.path)
      if (!file) throw new Error()
      return { generation: state.generation, bytes: file.bytes }
    }),
    signal,
  )
  const current = async () =>
    (await db.voiceModel.get('state'))?.generation === generation && !(await db.deletion.get('all'))
  const invalidate = () => stale.abort()
  const watch = liveQuery(() => current().catch(() => false)).subscribe({
    next: (ok) => {
      if (!ok) invalidate()
    },
    error: invalidate,
  })
  let worker: Worker | undefined
  try {
    await abortable(verifyFile(voiceFile, bytes), signal)
    signal.throwIfAborted()
    const task = new Worker(new URL('./voice-worker.ts', import.meta.url), { type: 'module' })
    worker = task
    await abortable(
      new Promise<void>((resolve, reject) => {
        task.onerror = (e) => {
          e.preventDefault()
          reject(new Error())
        }
        task.onmessageerror = () => reject(new Error())
        task.onmessage = (e) => (e.data === true ? resolve() : reject(new Error()))
        task.postMessage(bytes, [bytes])
      }),
      signal,
    )
    if (!(await abortable(current(), signal))) throw new Error()
    signal.throwIfAborted()
    return generation
  } finally {
    worker?.terminate()
    watch.unsubscribe()
  }
}
