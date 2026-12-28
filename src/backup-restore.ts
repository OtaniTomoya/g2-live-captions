import { readSnapshot } from './backup-snapshot'
import type { Settings } from './config'
import type { CueRow, MinuteRow, SegmentRow, SessionRow } from './db'
import type { MemoryCard } from './memory-store'
import type { Note } from './notes'
import type { Recap, RecapSettings } from './recap'
import type { TaskRow } from './tasks'

// Preserve absence when Zod's optional output type also admits explicit undefined.
function present<T extends object>(row: T) {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>
  }
}

export function prepareHistory(bytes: Uint8Array, settings: Settings) {
  const { conversations, personal, folders, preferences, templates } = readSnapshot(bytes, settings)
  const people = new Map<string, Record<string, string>>()
  for (const group of personal.people) {
    const token = crypto.randomUUID()
    for (const { sessionId, id } of group) {
      const links = people.get(sessionId) ?? {}
      links[id] = token
      people.set(sessionId, links)
    }
  }
  const sessions: SessionRow[] = [],
    segments: SegmentRow[] = [],
    minutes: MinuteRow[] = [],
    cues: CueRow[] = [],
    recaps: Recap[] = []
  for (const { info, speech, history } of conversations) {
    const { processing, suggestedTitle, marks, estimate, ...saved } = info
    const sessionId = info.id
    const links = people.get(sessionId)
    sessions.push({
      ...present(saved),
      ...(estimate && { estimate: { ...estimate, epoch: crypto.randomUUID() } }),
      ...(marks && { marks: present(marks) }),
      participants: speech.participants,
      ...(links && { peopleLinks: links }),
      transcriptRevision: history.revision,
      ...(processing && {
        post: {
          id: crypto.randomUUID(),
          phase: processing,
          spent: info.postCalls ?? 0,
          revision: history.revision,
          attempts: 0,
          ...(suggestedTitle && { title: suggestedTitle }),
        },
      }),
      state: {
        ai: { showSupport: false, showMinutes: false },
        cueState: 'off',
        cuePausedUntil: null,
        summary: '',
        summarizedThrough: 0,
        recordingDesired: false,
        lastRecapAt: null,
        prepNote: '',
      },
    })
    for (const row of speech.segments) segments.push({ ...present(row), sessionId })
    for (const row of history.minutes) minutes.push({ ...present(row), sessionId })
    for (const row of history.cues) cues.push({ ...present(row), sessionId })
    if (history.recap) recaps.push({ ...present(history.recap), sessionId, generation: crypto.randomUUID() })
  }
  const notes: Note[] = personal.notes.map((row) => ({ ...present(row), version: crypto.randomUUID() }))
  const cards: MemoryCard[] = personal.cards.map((row) => ({ ...row, version: crypto.randomUUID() }))
  const tasks: TaskRow[] = personal.tasks.map((row) => ({ ...present(row), revision: 1 }))
  const recapSettings: RecapSettings = {
    id: 'preferences',
    version: 1,
    custom: templates.custom,
    defaults: templates.defaults,
  }
  return {
    sessions,
    segments,
    minutes,
    cues,
    recaps,
    folders: [...folders.values()],
    notes,
    cards,
    tasks,
    modes: preferences.modes,
    recapSettings,
  }
}
