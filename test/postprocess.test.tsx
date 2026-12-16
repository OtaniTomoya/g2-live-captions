// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { acknowledgeSpeakers, deleteSession, finalizeSession, saveTranscript, usageOn } from '../src/db'
import { processSession, stopAutomatic } from '../src/postprocess'
import { speakerWarnings } from '../src/transcript/review'
import { StubTransport, session } from './helpers/lifecycle'
import { harness } from './helpers/ui'

const result = JSON.stringify({
  points: [{ kind: 'overview', text: '提出は木曜。', sources: [{ turn: 1, quote: '木曜' }] }],
})
const support = JSON.stringify({ verdicts: [{ point: 1, result: 'supported' }] })
async function setup(enabled = true) {
  const { db, store } = await harness()
  await db.sessions.add({ ...session('s'), title: '所有者の題名' })
  await db.segments.add({ sessionId: 's', at: 100, text: '提出は木曜', speaker: 'self' })
  await finalizeSession(db, 's', 300, undefined, { id: 'job', sessionCap: 10, destination: enabled ? 'a' : undefined })
  const transport = new StubTransport()
  transport.replies.push(result, support)
  const destination = { summaryDestination: vi.fn(() => 'a'), verifyDestination: vi.fn(async () => true) }
  const refresh = vi.fn()
  const abort = new AbortController()
  const online = vi.fn(() => true)
  const run = () =>
    processSession(
      {
        db,
        transport,
        destination,
        refresh,
        online,
        getSettings: () => store.get().settings,
        savingAI: undefined,
        now: () => 400,
      },
      's',
      abort.signal,
    )
  return {
    run,
    db,
    transport,
    destination,
    refresh,
    online,
    abort,
    post: async () => (await db.sessions.get('s'))?.post,
    count: async () => (await usageOn(db, 400)).llmCalls,
  }
}
it('publishes exactly once with a separately labelled title and atomic reservations', async () => {
  const { run, db, post, count, transport } = await setup()
  await Promise.all([run(), run()])
  await run()
  expect(await post()).toMatchObject({ phase: 'done', spent: 2, total: 2, title: '提出は木曜' })
  expect((await db.sessions.get('s'))?.title).toBe('所有者の題名')
  expect(await db.recaps.get('s')).toBeDefined()
  expect(await count()).toBe(2)
  expect(transport.calls).toHaveLength(2)
})
it.each(['local', 'provider', 'unverified', 'manual'] as const)('uses no slot for %s', async (reason) => {
  const { run, db, post, count, destination, transport } = await setup(reason !== 'local')
  if (reason === 'provider') destination.summaryDestination.mockReturnValue('b')
  if (reason === 'unverified') destination.verifyDestination.mockResolvedValue(false)
  if (reason === 'manual') await stopAutomatic(db, 's')
  await run()
  expect(await post()).toMatchObject({ phase: reason === 'local' ? 'local' : 'stopped', spent: 0 })
  expect(await count()).toBe(0)
  expect(transport.calls).toHaveLength(0)
})
it('recovers a dispatched job without sending anything again', async () => {
  const { run, db, post, transport } = await setup()
  await db.sessions.update('s', { 'post.phase': 'sending', 'post.spent': 1 })
  await run()
  expect(await post()).toMatchObject({ phase: 'stopped', spent: 1 })
  expect(transport.calls).toHaveLength(0)
})
it.each(['provider', 'manual', 'delete', 'exit'] as const)(
  'keeps the reservation on %s and never replays',
  async (reason) => {
    const { run, db, post, count, transport, destination, abort } = await setup()
    vi.spyOn(transport, 'complete').mockImplementation(async () => {
      expect(await post()).toMatchObject({ phase: 'sending', spent: 1 })
      if (reason === 'provider') destination.summaryDestination.mockReturnValue('b')
      if (reason === 'manual') await stopAutomatic(db, 's', '手動')
      if (reason === 'delete') await deleteSession(db, 's')
      if (reason === 'exit') abort.abort()
      return result
    })
    await run()
    await run()
    if (reason === 'delete') expect(await db.sessions.get('s')).toBeUndefined()
    else
      expect(await post()).toMatchObject({
        phase: 'stopped',
        spent: 1,
        ...(reason === 'manual' && { message: '手動' }),
      })
    expect(await db.recaps.get('s')).toBeUndefined()
    expect(await count()).toBe(1)
    expect(transport.complete).toHaveBeenCalledTimes(1)
  },
)
it('rejects a destination change after charging but before dispatch', async () => {
  const { run, destination, transport, count } = await setup()
  destination.verifyDestination.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false)
  await run()
  expect(await count()).toBe(1)
  expect(transport.calls).toHaveLength(0)
})
it('stops after three offline attempts across recovery', async () => {
  const { run, db, post, count, online } = await setup()
  await db.sessions.update('s', { 'post.attempts': 2 })
  online.mockReturnValue(false)
  await run()
  expect(await post()).toMatchObject({ phase: 'stopped', attempts: 3 })
  expect(await count()).toBe(0)
})

it('keeps evidence for terminology in the same extraction without applying changes', async () => {
  const { db, transport, run } = await setup()
  await db.segments.bulkAdd([
    { sessionId: 's', at: 110, speaker: 'self', text: 'グラウドで共有' },
    { sessionId: 's', at: 120, speaker: 'other', text: 'クラウドでお願いします' },
  ])
  const good = { turn: 2, before: 'グラウド', after: 'クラウド' }
  transport.replies[0] = JSON.stringify({
    ...JSON.parse(result),
    edits: [good, { turn: 3, before: 'クラウド', after: '未知語' }, { turn: 4, before: '存在しない', after: '木曜' }],
  })
  await run()
  expect(transport.calls[0]?.system).toContain('用語の誤認識')
  expect(transport.calls).toHaveLength(2)
  expect((await db.recaps.get('s'))?.terms).toEqual([{ ...good, evidence: 3 }])
  expect((await db.segments.toArray())[1]?.editedText).toBeUndefined()
})
it('uses role evidence, not names, and invalidates acknowledgment only for attribution changes', async () => {
  const { db } = await setup()
  const people = Array.from({ length: 3 }, () => ({ id: crypto.randomUUID(), name: '同名' }))
  const source = (await db.segments.toArray())[0]!
  const row = { ...source, participantId: people[0]!.id }
  const rows = [
    row,
    { ...row, speaker: 'other' as const },
    { ...row, participantId: people[1]!.id },
    { ...source, speaker: 'unknown' as const },
  ]
  expect(speakerWarnings([], rows)).toEqual([])
  expect(speakerWarnings(people, rows).map((w) => w.reason)).toEqual([
    '同じ参加者に自分と相手の発言があります',
    '同じ参加者に自分と相手の発言があります',
    '自分の発言が複数の参加者に分かれています',
    '参加者が未割り当てです',
  ])
  const id = row.id!
  await saveTranscript(db, 's', 0, people, [{ id, participantId: row.participantId }], () => true)
  await expect(acknowledgeSpeakers(db, 's', 1, () => false)).rejects.toThrow()
  expect((await db.sessions.get('s'))?.speakersReviewed).toBeUndefined()
  expect(await acknowledgeSpeakers(db, 's', 1, () => true)).toBe(true)
  await saveTranscript(db, 's', 1, people, [{ id, participantId: row.participantId, editedText: '金曜' }], () => true)
  expect((await db.sessions.get('s'))?.speakersReviewed).toBe(true)
  await saveTranscript(db, 's', 2, people.slice(1), [], () => true)
  expect((await db.sessions.get('s'))?.speakersReviewed).toBeUndefined()
  expect((await db.segments.get(id))?.participantId).toBeUndefined()
  expect(await acknowledgeSpeakers(db, 's', 1, () => true)).toBe(false)
})
