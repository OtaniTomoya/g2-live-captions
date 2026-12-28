import { expect, it } from 'vitest'
import { projectConversation, projectFolders, readConversation, readFolders } from '../src/backup-session'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import type { SessionRow } from '../src/db'
import { session } from './helpers/lifecycle'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const id = crypto.randomUUID()
const f = { id: crypto.randomUUID(), name: '合成', key: 'cached', revision: '不要' }
const folders = readFolders(projectFolders([f], settings), settings)
const s: SessionRow = {
  ...session(id),
  folderId: f.id,
  endedAt: 100,
  marks: { 出来事: [3] },
  post: {
    id: 'job',
    revision: 0,
    phase: 'sending',
    attempts: 2,
    destination: 'https://example.invalid',
    spent: 2,
    title: '仮題',
  },
  gaps: [{ from: 1, to: 2 }],
  saveIncomplete: true,
}
const detail = {
  session: s,
  segments: [{ sessionId: id, id: 3, at: 20, text: '合成発話', speaker: 'self' as const }],
  minutes: [],
  cues: [],
  tasks: [],
}
it('keeps suggestion, marks and gaps but no processing grant or destination', () => {
  const raw = JSON.stringify(projectConversation(detail, folders, settings))
  for (const forbidden of ['job', 'example.invalid', 'sending', 'recordingDesired', 'state', 'memory'])
    expect(raw).not.toContain(forbidden)
  const value = readConversation(JSON.parse(raw), folders, settings)
  expect(value.info).toMatchObject({
    suggestedTitle: '仮題',
    processing: 'stopped',
    postCalls: 2,
    marks: s.marks,
    gaps: s.gaps,
    saveIncomplete: true,
  })
  expect(value.info.title).toBeUndefined()
  expect(folders.get(f.id)).toEqual({ id: f.id, name: f.name, key: f.name })
})
it('refuses missing folders, duplicate names and marks targeting a different store', () => {
  expect(() => projectConversation(detail, new Map(), settings)).toThrow()
  expect(() => projectFolders([f, { ...f, id: crypto.randomUUID(), name: ' 合成 ' }], settings)).toThrow()
  const data = projectConversation(detail, folders, settings)
  expect(() => readConversation({ ...data, info: { ...data.info, marks: { cue: [3] } } }, folders, settings)).toThrow()
  expect(() => readConversation({ ...data, info: { ...data.info, post: s.post } }, folders, settings)).toThrow()
})
it.each(['acknowledged', 'uncertain', 'skipped'] as const)(
  'retains only the %s sharing outcome across edits',
  (state) => {
    const post = { ...s.post!, memory: { state, launch: 'excluded-launch', consent: 'excluded-grant' } }
    for (const session of [
      { ...s, post },
      { ...s, post: undefined, previousSharing: state },
    ]) {
      const value = projectConversation({ ...detail, session }, folders, settings)
      expect(value.info).toHaveProperty('previousSharing', state)
      expect(JSON.stringify(value)).not.toContain('excluded-')
    }
  },
)
