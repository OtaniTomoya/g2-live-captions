import { z } from 'zod'

const id = z.string().regex(/^[a-f0-9]{32}$/)
const code = z.string().regex(/^[A-HJ-NP-Z2-9]{6}$/)
const ticket = z.strictObject({ code, session: id })
const joined = z.strictObject({ session: id, guest: z.string().regex(/^g2qg_[0-9a-f]{32}$/) })
const question = z.strictObject({
  id,
  text: z.string().min(1).max(480),
  name: z.string().max(64),
  votes: z.number().int().min(0).max(500),
  voted: z.boolean(),
})
const listing = z.strictObject({ questions: z.array(question).max(100) })
const ack = z.strictObject({ id })
export type Question = z.infer<typeof question>
export type Participant = z.infer<typeof joined> & { code: string }

export function readTicket() {
  const fragment = location.hash
  if (!location.href.includes('#')) return undefined
  history.replaceState(null, '', '/join')
  const [room, session, ...extra] = fragment.slice(1).split('.')
  if (extra.length) return null
  return ticket.safeParse({ code: room, session }).data ?? null
}

export class Rejected extends Error {
  constructor(readonly status: number) {
    super()
  }
}

async function post(body: Record<string, string>, signal: AbortSignal) {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(10000)])
  const response = await fetch('/guest', {
    method: 'POST',
    body: new URLSearchParams(body),
    signal: limit,
    credentials: 'omit',
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'origin',
  })
  limit.throwIfAborted()
  if (!response.ok) throw new Rejected(response.status)
  const result: unknown = await response.json()
  limit.throwIfAborted()
  return result
}

export async function join(input: string, session: string | undefined, signal: AbortSignal): Promise<Participant> {
  const value = code.parse(input.trim().toUpperCase())
  const result = joined.parse(await post({ action: 'join', code: value, ...(session ? { session } : {}) }, signal))
  if (session && result.session !== session) throw new Rejected(403)
  return { code: value, ...result }
}

export async function questions(room: Participant, signal: AbortSignal) {
  return listing.parse(await post({ ...room, action: 'list' }, signal)).questions
}
export async function vote(room: Participant, id: string, signal: AbortSignal) {
  const result = ack.parse(await post({ ...room, action: 'vote', id }, signal))
  if (id !== result.id) throw new Error()
}
export class Draft {
  private requestId = ''
  edit() {
    this.requestId = ''
  }
  async send(room: Participant, text: string, name: string, signal: AbortSignal) {
    this.requestId ||= crypto.randomUUID().replaceAll('-', '')
    const result = await post(
      {
        ...room,
        action: 'ask',
        text: text.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        requestId: this.requestId,
      },
      signal,
    )
    ack.parse(result)
    this.edit()
  }
}
