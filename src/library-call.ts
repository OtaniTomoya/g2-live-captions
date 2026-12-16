import { documentCredential, type Settings } from './config'
import { type AppDB, localDay, type Receipt, takeDailyCall } from './db'
import { textProblem } from './file-text'
import type { LocalFile } from './files'
import { answerFromDocuments, documentEvidence, libraryPrompt, libraryVerify } from './library-proof'
import type { Passage } from './library-rank'
import { sections } from './library-sections'
import { abortable, LlmError, type LlmTransport } from './llm/client'
import { recapWire, verificationSchema } from './recap'

export type LibraryRequest = { files: LocalFile[]; passages: Passage[]; question: string; settings: Settings }
export async function askLibrary(
  { files, passages, question, settings }: LibraryRequest,
  db: AppDB,
  transport: LlmTransport,
  now: () => number,
  active: () => boolean,
  lifetime: AbortSignal,
) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(75000)])
  const check = () => {
    signal.throwIfAborted()
    if (!active() || !settings.display.showSupport) throw Error('changed')
  }
  check()
  if (question.length > 1000 || textProblem(question)) throw Error('question')
  const speech = documentEvidence(files, passages)
  const chosen = [...new Set(speech.map((t) => t.ordinal))]
  const selected = chosen.map((index) => files[index - 1]!)
  const ids = selected.map((f) => f.id)
  const safe = (s: string) => {
    if (documentCredential(s, settings)) throw Error('credential')
  }
  safe(question)
  for (const part of speech) safe(part.text)
  const verifyFiles = async () => {
    if (await db.deletion.get('all')) throw Error('changed')
    const meta = await db.files.bulkGet(ids)
    if (meta.some((f, i) => !f || f.title !== selected[i]?.title || f.folderId !== selected[i]?.folderId))
      throw Error('changed')
    check()
  }
  const current = () => abortable(db.transaction('r', [db.files, db.deletion], verifyFiles), signal)
  await current()
  const originals = new Map<number, { body: string; kind?: 'xlsx' }>()
  for (const ordinal of chosen) {
    const f = files[ordinal - 1]!
    safe(f.title)
    const source = await abortable(db.fileBodies.get(f.id), signal)
    if (!source) throw Error('changed')
    safe(source.body)
    const entries = speech.filter((t) => t.ordinal === ordinal)
    sections(
      source.body,
      source.kind === 'xlsx',
      entries.map((t) => ({ ...t, quote: t.text })),
    )
    originals.set(ordinal, source)
    check()
  }
  const points = await answerFromDocuments(speech, safe, async (data, verify) => {
    check()
    const user = JSON.stringify({ question, ...(data as object) })
    safe(user)
    const problem = transport.preflight('actions')
    if (problem) throw new LlmError(problem)
    const receipt: Receipt = {}
    const slot = await abortable(
      db.transaction('rw', [db.files, db.deletion, db.usage], async () => {
        await verifyFiles()
        const slot = await takeDailyCall(db, now, () => settings.caps.dailyCalls - (verify ? 0 : 1), signal, {
          receipt,
          validate: check,
        })
        check()
        return slot
      }),
      signal,
    )
    if (!slot.ok) throw new LlmError('cap')
    await current()
    check()
    if (slot.row.day !== localDay(now())) throw Error('changed')
    const response = await abortable(
      transport.complete(
        {
          kind: 'action',
          use: 'actions',
          singleAttempt: 'references',
          receipt,
          system: verify ? libraryVerify : libraryPrompt,
          user,
          maxTokens: settings.caps.actionMaxTokens,
          schema: verify
            ? { name: 'verify_documents', zod: verificationSchema }
            : { name: 'document_answer', zod: recapWire.responseSchema },
        },
        signal,
      ),
      signal,
    )
    check()
    safe(response)
    return response
  })
  const sources = points.flatMap((p) => p.sources)
  const locations = new Map<(typeof sources)[number], ReturnType<typeof sections>[number]>()
  for (const [ordinal, source] of originals) {
    const group = sources.filter((s) => speech[s.turn - 1]?.ordinal === ordinal)
    const hits = sections(
      source.body,
      source.kind === 'xlsx',
      group.map((s) => ({ ...speech[s.turn - 1]!, quote: s.quote })),
    )
    group.forEach((s, i) => {
      locations.set(s, hits[i]!)
    })
  }
  await current()
  check()
  return points.map((p) => ({
    text: p.text,
    sources: p.sources.map((s) => ({ ...speech[s.turn - 1]!, ...locations.get(s)!, quote: s.quote })),
  }))
}

export type LibraryAnswer = Awaited<ReturnType<typeof askLibrary>>
export type LibraryReply = { message: string; answer?: LibraryAnswer }
