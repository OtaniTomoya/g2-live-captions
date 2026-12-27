import { liveQuery } from 'dexie'
import type { AppDB, PostJob } from './db'
import { initialRecapSettings, selectedRecap } from './recap'
import { generateRecap, type RecapDependencies } from './recap-job'
import { COMMAND_SUCCESS, memoryText, sendCommand } from './terminal'

export interface Destination {
  verifyMemory?(id: string): Promise<boolean>
  memoryDestination?(): string | undefined
  summaryDestination(): string | undefined
  verifyDestination(id: string): Promise<boolean>
}
type Options = RecapDependencies & {
  launch?: string
  sharing?: AbortSignal
  destination: Destination
  refresh: () => void
  online?: () => boolean
}
const interrupted = '自動整理が中断されました。要約を作成すると、改めて利用回数を使います。'
const disabled =
  '終了時に要約用AIを利用できなかったため、端末内で整理しました。必要ならモードとAI設定を確認し、「要約を作成」を押してください。'
const changed =
  '終了時と同じ設定を確認できないため停止しました。自動では再開しません。議事録と接続先、利用上限を確認し、必要なら「要約を作成」を押してください。'
const pending = (post?: PostJob) => post?.phase === 'queued' || post?.phase === 'sending'

async function change(db: AppDB, id: string, job: string | undefined, update: (old: PostJob) => PostJob | undefined) {
  return db.transaction('rw', db.sessions, db.deletion, async () => {
    const row = await db.sessions.get(id)
    const old = row?.post
    if (
      !row ||
      row.endedAt === null ||
      !old ||
      (job !== undefined && old.id !== job) ||
      !pending(old) ||
      old.revision !== (row.transcriptRevision ?? 0) ||
      (await db.deletion.get('all'))
    )
      return
    const post = update(old)
    if (post) await db.sessions.update(id, { post })
    return post
  })
}

export async function stopAutomatic(db: AppDB, id: string, message = interrupted) {
  await change(db, id, undefined, (p) => ({ ...p, phase: 'stopped', message }))
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    if (signal.aborted) done()
  })
}

/** One owner per session. A committed dispatch can never be claimed again. */
export async function processSession(opts: Options, id: string, signal: AbortSignal) {
  let acquired = false
  try {
    const locks = globalThis.navigator?.locks
    if (locks?.request) {
      await locks.request('g2lc-post-' + opts.db.name + '-' + id, { ifAvailable: true }, async (lock) => {
        if (!lock) return
        acquired = true
        await processOwned(opts, id, signal)
      })
      return
    }
  } catch (error) {
    if (acquired) throw error
  }
  return processOwned(opts, id, signal)
}

async function processOwned(opts: Options, id: string, signal: AbortSignal) {
  const { db, destination, refresh } = opts
  const session = await db.sessions.get(id)
  const original = session?.post
  if (!session || !original || !pending(original) || signal.aborted) return
  if (original.phase === 'sending') {
    await change(db, id, original.id, (p) => ({ ...p, phase: 'stopped', message: interrupted }))
    refresh()
    return
  }
  const token = crypto.randomUUID()
  const job = await change(db, id, original.id, (p) =>
    p.phase === 'queued' && p.spent === 0 ? { ...p, id: token } : undefined,
  )
  if (!job) return
  const update = (fn: (p: PostJob) => PostJob) => change(db, id, token, fn)
  const stop = async (message: string) => {
    await update((p) => (signal.aborted && !p.spent ? p : { ...p, phase: 'stopped', message }))
    refresh()
  }
  const target = job.destination
  if (!target) {
    await update((p) => ({ ...p, phase: 'local', message: p.message ?? disabled }))
    refresh()
    return
  }
  const valid = () => !signal.aborted && destination.summaryDestination() === target
  let reserved = false
  let mismatch = false
  const verify = async () => {
    try {
      if (valid() && (await destination.verifyDestination(target)) && valid()) return true
    } catch (error) {
      if (!reserved) throw error
    }
    mismatch = true
    return false
  }
  for (let attempt = job.attempts; attempt < 3; attempt++) {
    if (signal.aborted) return
    if (!valid()) return stop(changed)
    if (opts.online?.() === false) {
      await update((p) => ({ ...p, message: '接続の回復を待っています。' }))
      refresh()
      return
    }
    if (job.message && !(await update(({ message: _, ...p }) => p))) return
    try {
      if (!(await verify())) return stop(changed)
      const prefs = (await db.recapSettings.get('preferences')) ?? initialRecapSettings
      const mode = await db.modes.get(session.modeId)
      const choice = selectedRecap(prefs, mode?.id)
      const result = await generateRecap(
        {
          ...opts,
          automatic: {
            valid,
            verify,
            dispatch: async (spent, total) => {
              const post = await change(db, id, token, (p) =>
                p.spent === spent - 1 ? { ...p, phase: 'sending', spent, total, attempts: attempt + 1 } : undefined,
              )
              if (!post) throw new Error('stale')
            },
          },
        },
        {
          sessionId: id,
          postId: token,
          revision: job.revision,
          generation: undefined,
          settingsVersion: prefs.version,
          templateId: choice.id,
          style: choice.style,
        },
        signal,
        () => {
          reserved = true
          refresh()
        },
      )
      if (!result.ok) await stop(!signal.aborted && (mismatch || !valid()) ? changed : result.message)
      else {
        await shareAutomatic(opts, id, token, signal).catch(() => {})
        refresh()
      }
      return
    } catch {
      const row = await db.sessions.get(id)
      if (row?.post?.id !== token || !pending(row.post)) return
      if (row.post.spent) return stop(interrupted)
      if (signal.aborted || !(await update((p) => (signal.aborted ? p : { ...p, attempts: attempt + 1 })))) return
      if (attempt < 2) await delay(1000 * (attempt + 1), signal)
    }
  }
  await stop(
    '自動整理を開始できませんでした。アプリを開き直し、議事録の設定と端末の保存状態を確認してから、必要なら「要約を作成」を押してください。',
  )
}

async function shareAutomatic(opts: Options, id: string, token: string, parent: AbortSignal) {
  const cancel = new AbortController()
  const signal = AbortSignal.any([parent, cancel.signal, ...(opts.sharing ? [opts.sharing] : [])])
  const { destination, db, getSettings } = opts
  const post = (await db.sessions.get(id))?.post
  const request = post?.memory
  if (
    !request ||
    post?.id !== token ||
    post.phase !== 'done' ||
    request.state !== 'skipped' ||
    !request.launch ||
    request.launch !== opts.launch
  )
    return
  const settings = getSettings()
  const row = settings.agents.find((r) => r.id === settings.defaultAgentId)
  const active = () =>
    !signal.aborted &&
    !document.hidden &&
    settings === getSettings() &&
    !opts.savingAI?.() &&
    destination.memoryDestination?.() === request.consent
  const verify = async () => active() && !!(await destination.verifyMemory?.(request.consent)) && active()
  if (!row || row.kind === 'model' || !(await verify())) return
  const recap = await db.recaps.get(id)
  if (!recap || recap.generation !== request.generation || recap.revision !== 0) return
  const text = memoryText(recap, settings)
  if (!text) return
  async function check(state: 'skipped' | 'uncertain') {
    const session = await db.sessions.get(id)
    if (session?.mergeId) throw new Error('merged')
    const current = session?.post
    if (
      current?.id !== token ||
      current.phase !== 'done' ||
      current.memory?.state !== state ||
      current.memory.generation !== recap?.generation ||
      current.memory.consent !== request?.consent ||
      current.memory.launch !== opts.launch ||
      (await db.memoryGrants.get('agent'))?.generation !== request?.consent ||
      (await db.deletion.count()) ||
      !active()
    )
      throw new Error('expired')
  }
  const watch = liveQuery(() =>
    db
      .transaction('r', db.sessions, db.recaps, db.memoryGrants, db.deletion, async () => {
        const saved = await db.sessions.get(id)
        const current = await db.recaps.get(id)
        return (
          !saved?.mergeId &&
          saved?.post?.id === token &&
          current?.generation === recap.generation &&
          memoryText(current, settings) === text &&
          (await db.memoryGrants.get('agent'))?.generation === request.consent &&
          !(await db.deletion.count())
        )
      })
      .catch(() => false),
  ).subscribe({
    next: (valid) => {
      if (!valid) cancel.abort()
    },
    error: () => cancel.abort(),
  })
  try {
    const result = await sendCommand(
      db,
      settings,
      row,
      text,
      signal,
      active,
      () => {},
      fetch,
      opts.now,
      undefined,
      undefined,
      recap,
      {
        mark: async () => {
          await check('skipped')
          await db.sessions.update(id, { 'post.memory.state': 'uncertain' })
        },
        verify: async () => {
          if (!(await verify())) throw new Error('expired')
        },
        check: () => check('uncertain'),
      },
    )
    if (result === COMMAND_SUCCESS && active())
      await db.transaction('rw', db.sessions, db.deletion, db.memoryGrants, async () => {
        await check('uncertain')
        await db.sessions.update(id, { 'post.memory.state': 'acknowledged' })
      })
  } finally {
    watch.unsubscribe()
  }
}
