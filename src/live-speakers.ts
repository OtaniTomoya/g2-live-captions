import { containsCredential, type Settings } from './config'
import { type AppDB, type Participant, participantName, type SegmentRow } from './db'
import type { Segment } from './transcript/store'

export type LabelEdit = { revision: number; lines: readonly number[]; target: number; name?: string }

// A number is a position in the user's list, never an inferred voice or SDK role.
export function labelCommand(text: string) {
  const match = /^\s*(?:話者\s*([0-9０-９]+)\s*(?:は|[:：=＝])|speaker\s+([0-9０-９]+)\s+is\b)\s*([\s\S]*)$/iu.exec(
    text,
  )
  if (!match || /[?？]\s*$/u.test(text)) return
  return {
    target: Number((match[1] ?? match[2] ?? '').normalize('NFKC')),
    name: (match[3] ?? '').trim().replace(/[。.]$/u, ''),
  }
}

export class LiveSpeakers {
  readonly edited = new WeakSet<Segment>()
  people: readonly Participant[] = []
  revision = 0
  busy = false
  // The transcript ring owns these keys. A retried append keeps the same row.
  readonly rows = new WeakMap<Segment, SegmentRow>()
  async change(
    db: AppDB | null,
    sessionId: string,
    segments: readonly Segment[],
    edit: LabelEdit,
    settings: Settings,
    active: () => boolean,
  ) {
    const { revision, lines, target, name } = edit
    if (
      !active() ||
      revision !== this.revision ||
      !Number.isSafeInteger(target) ||
      target < 0 ||
      target > this.people.length + 1
    )
      return false
    const ids = new Set(lines)
    const selected = segments.filter((s) => ids.has(s.id))
    if (selected.length !== ids.size || ids.size !== lines.length) return false
    const people = this.people.slice()
    let person = people[target - 1]
    if (name !== undefined) {
      const parsed = participantName.safeParse(name)
      if (!target || !parsed.success || containsCredential(parsed.data, settings)) return false
      if (!person && !ids.size) return false
      person = { id: person?.id ?? crypto.randomUUID(), name: parsed.data }
      people[target - 1] = person
    } else if (!ids.size || (target && !person)) return false
    const participantId = person?.id
    const rows = selected.map((s) => this.rows.get(s))
    if (db) {
      await db.transaction('rw', db.sessions, db.segments, db.deletion, async () => {
        const session = await db.sessions.get(sessionId)
        if (
          !session ||
          session.endedAt !== null ||
          (session.transcriptRevision ?? 0) !== 0 ||
          (session.liveSpeakerRevision ?? 0) !== revision ||
          (await db.deletion.get('all')) ||
          !active()
        )
          throw new Error('stale')
        for (const row of rows) {
          if (!row?.id) throw new Error('unsaved')
          const stored = await db.segments.get(row.id)
          if (
            !stored ||
            stored.sessionId !== sessionId ||
            stored.text !== row.text ||
            stored.speaker !== row.speaker ||
            stored.at !== row.at ||
            stored.participantId !== row.participantId
          )
            throw new Error('changed')
          await db.segments.update(row.id, { participantId })
        }
        await db.sessions.update(sessionId, {
          participants: people,
          liveSpeakerRevision: revision + 1,
          speakersReviewed: false,
        })
        if (!active()) throw new Error('expired')
      })
    }
    this.people = people
    this.revision++
    selected.forEach((seg, i) => {
      this.edited.add(seg)
      this.rows.set(seg, {
        ...(rows[i] ?? { sessionId, text: seg.text, speaker: seg.speaker, at: seg.at }),
        participantId,
      })
    })
    return true
  }
}
