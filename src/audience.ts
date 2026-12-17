import encodeQR from 'qr'
import { z } from 'zod'
import { audienceRecord, containsCredential, roomRecord, type Settings } from './config'
import { audienceOrigin } from './providers'
import { limitedBody } from './search'

export type Presenter = z.infer<typeof audienceRecord>
export type Room = z.infer<typeof roomRecord>
const id = z.string().regex(/^[0-9a-f]{32}$/)
const item = z.strictObject({
  id,
  text: z.string().min(1).max(480),
  name: z.string().max(64),
  votes: z.number().int().min(0).max(500),
  voted: z.boolean(),
})
export type AudienceQuestion = z.infer<typeof item>
export function invitation(origin: string, room: Room) {
  if (origin !== audienceOrigin() || !roomRecord.safeParse(room).success) return
  try {
    return encodeQR(origin + '/join#' + room.code + '.' + room.session, 'data-url', { scale: 5 })
  } catch {
    return
  }
}
export class AudienceFailure extends Error {
  constructor(readonly status: number) {
    super()
  }
}
export async function present(
  connection: Presenter,
  command:
    | { action: 'start' }
    | { action: 'list' | 'close'; room: Room }
    | { action: 'answer'; room: Room; id: string },
  signal: AbortSignal,
  settings: () => Settings,
) {
  const { origin, apiKey } = audienceRecord.parse(connection)
  if (signal.aborted || origin !== audienceOrigin() || settings().audience !== connection) throw new AudienceFailure(0)
  const limit = AbortSignal.any([signal, AbortSignal.timeout(10000)])
  const body = new URLSearchParams({ action: command.action })
  if (command.action !== 'start') {
    const room = roomRecord.parse(command.room)
    body.set('code', room.code)
    body.set('session', room.session)
    if (command.action === 'answer') body.set('id', id.parse(command.id))
  }
  const response = await fetch(origin + '/present', {
    method: 'POST',
    body,
    headers: { Authorization: 'Bearer ' + apiKey },
    signal: limit,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    cache: 'no-store',
  })
  if (!response.ok) throw new AudienceFailure(response.status)
  const value: unknown = await limitedBody(response, limit).json()
  limit.throwIfAborted()
  if (settings().audience !== connection || origin !== audienceOrigin()) throw new AudienceFailure(0)
  switch (command.action) {
    case 'start':
      return { action: 'start', room: roomRecord.parse(value) } as const
    case 'list': {
      const { questions } = z.strictObject({ questions: z.array(item).max(100) }).parse(value)
      if (new Set(questions.map((q) => q.id)).size !== questions.length) throw new AudienceFailure(0)
      const safe = (s: string) => (containsCredential(s, settings()) ? '（非表示）' : s)
      return {
        action: 'list',
        questions: questions.map((q) => ({ ...q, text: safe(q.text), name: safe(q.name) })),
      } as const
    }
    case 'close':
      z.strictObject({ closed: z.literal(true) }).parse(value)
      return { action: 'close' } as const
    case 'answer':
      z.strictObject({ id: z.literal(command.id) }).parse(value)
      return { action: 'answer', id: command.id } as const
  }
}
