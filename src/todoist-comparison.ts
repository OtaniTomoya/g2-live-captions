import type { Settings } from './config'
import type { TaskLink } from './task-links'
import { compareLinkedTask, taskObservation } from './task-sync'
import type { TaskRow } from './tasks'
import type { todoistItems } from './todoist-projects'

type Reader = ReturnType<typeof todoistItems>
export async function compareTodoist(reader: Reader, link: TaskLink, row: TaskRow, settings: Settings) {
  const local = taskObservation(row)
  if (
    settings.privateMode ||
    settings.todoist?.generation !== reader.account ||
    link.generation !== reader.generation ||
    row.id !== link.local ||
    link.write ||
    typeof local === 'string' ||
    !reader.active()
  )
    return
  const saved = structuredClone(link)
  const result = await reader.linked(saved.remote, saved.version, saved.baseline.done)
  if (!reader.active() || 'error' in result || result.item.remote !== saved.remote) return
  const plan = compareLinkedTask(local, result.item.value, saved.baseline, settings)
  if (plan.kind === 'skip') return
  return { local, baseline: saved.baseline, plan, ...result }
}
