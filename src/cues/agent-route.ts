import { abortable, type Timers } from '../llm/client'

// §136. Call after reserving the first slot. The caller must book fallback separately.
export async function agentReply(
  parent: AbortSignal,
  active: () => boolean,
  request: (signal: AbortSignal) => Promise<string>,
  timers: Timers,
  now: () => number,
) {
  const check = () => {
    parent.throwIfAborted()
    if (!active()) throw new DOMException('Cancelled', 'AbortError')
  }
  check()
  const end = new AbortController()
  const signal = AbortSignal.any([parent, end.signal])
  const expires = now() + 12000
  const deadline = timers.setTimeout(() => end.abort(), 12000)
  try {
    let text: string
    try {
      text = await abortable(request(signal), signal)
    } catch {
      check()
      return null
    }
    check()
    return !signal.aborted && now() < expires && text.trim() ? text : null
  } finally {
    timers.clearTimeout(deadline)
    end.abort()
  }
}

import { agentIssue } from '../agent'
import type { AgentRecord, Settings } from '../config'
import { isCaptionsOnly, type Mode } from '../modes'

export type Surface = 'cueAgent' | 'actionAgent'
export function grantRoute(row: AgentRecord) {
  return { id: row.id, revision: row.revision ?? row.id, consent: crypto.randomUUID() }
}
export function routeAgent(s: Settings, m: Mode, surface: Surface) {
  const grant = m[surface]
  if (!grant || s.privateMode || isCaptionsOnly(m)) return
  const row = s.agents.find((r) => r.id === grant.id)
  if (row && (row.revision ?? row.id) === grant.revision && !agentIssue(row, s)) return row
}

import type { AppDB } from '../db'
import { COMMAND_SUCCESS, sendCommand } from '../terminal'
import { agentPrompt, type CheckReason, type PromptContext } from './prompts'

export function requestModeAgent(opts: {
  db: AppDB
  settings: Settings
  row: AgentRecord
  mode: Mode
  day: string
  context: PromptContext
  task: CheckReason | string
  active: () => boolean
  signal: AbortSignal
  timers: Timers
  now: () => number
}) {
  const { db, settings, row, mode, day, context, task, active, signal, timers, now } = opts
  const surface = typeof task === 'string' ? 'actionAgent' : 'cueAgent'
  const { system, user } = agentPrompt(mode, context, task)
  return agentReply(
    signal,
    active,
    async (child) => {
      let answer = ''
      const result = await sendCommand(
        db,
        settings,
        row,
        user,
        child,
        active,
        (value) => {
          answer = value
        },
        fetch,
        now,
        undefined,
        undefined,
        undefined,
        undefined,
        { day, mode, surface, system },
      )
      return result === COMMAND_SUCCESS ? answer : ''
    },
    timers,
    now,
  )
}
