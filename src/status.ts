/**
 * Status arbitration for the single status line.
 *
 * Each source keeps its own latest status. The shown status is chosen by severity first
 * (error > warn > info), then by source priority (mic > stt > settings > llm). A source's
 * error stays until that same source reports something else, so a streaming AI answer can
 * never hide a recognition or permission failure.
 */
export type StatusSource = 'mic' | 'stt' | 'settings' | 'llm'
export type Severity = 'info' | 'warn' | 'error'

export interface Status {
  readonly severity: Severity
  /** Short, user-facing. Never a key or URL. */
  readonly text: string
}

export type StatusBoard = Readonly<Partial<Record<StatusSource, Status>>>

const SEVERITY_RANK: Record<Severity, number> = { error: 3, warn: 2, info: 1 }
const SOURCE_RANK: Record<StatusSource, number> = { mic: 4, stt: 3, settings: 2, llm: 1 }

/** Pure: returns a new board with `source` set (or cleared when status is null). */
export function report(board: StatusBoard, source: StatusSource, status: Status | null): StatusBoard {
  const next: Partial<Record<StatusSource, Status>> = { ...board }
  if (status === null) delete next[source]
  else next[source] = status
  return next
}

/** Pure: the one status to show, or null when nothing is reported. */
export function pickStatus(board: StatusBoard): { readonly source: StatusSource; readonly status: Status } | null {
  let best: { source: StatusSource; status: Status } | null = null
  for (const source of Object.keys(board) as StatusSource[]) {
    const status = board[source]
    if (!status) continue
    if (
      best === null ||
      SEVERITY_RANK[status.severity] > SEVERITY_RANK[best.status.severity] ||
      (SEVERITY_RANK[status.severity] === SEVERITY_RANK[best.status.severity] &&
        SOURCE_RANK[source] > SOURCE_RANK[best.source])
    ) {
      best = { source, status }
    }
  }
  return best
}
