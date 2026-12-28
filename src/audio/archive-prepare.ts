import { archiveCredential, recoverySecret } from '../archive-protocol'
import type { AppDB } from '../db'
import { abortable } from '../llm/client'
import { archiveOrigin } from '../providers'
import { ArchiveFailure, type ArchiveService, audioService } from './archive-client'
import { recordingGroup } from './archive-groups'

export type RecordingChoice = { service: ArchiveService; secret: string; days: 1 | 7 | 30 }

export async function prepareRecording(
  db: AppDB,
  sessionId: string,
  startedAt: number,
  choice: RecordingChoice,
  signal: AbortSignal,
  current: () => boolean,
) {
  const { secret, days } = choice
  const service = { ...choice.service }
  const { origin, apiKey } = service
  if (!origin || archiveOrigin() !== origin || !archiveCredential.safeParse(apiKey).success)
    throw new ArchiveFailure('access')
  if (!recoverySecret.safeParse(secret).success || apiKey.slice(5) === secret.slice(5))
    throw new ArchiveFailure('decrypt')
  if (![1, 7, 30].includes(days)) throw new ArchiveFailure('invalid')
  const limit = AbortSignal.any([signal, AbortSignal.timeout(20000)])
  const active = () => !limit.aborted && current() && origin === archiveOrigin()
  function check() {
    if (!active()) throw new ArchiveFailure('cancelled')
  }
  check()
  const { revision } = await audioService(service, limit, active).list()
  check()
  const group = await abortable(recordingGroup(db, sessionId, startedAt, origin, active), limit)
  check()
  return { service, secret, days, group, revision }
}
