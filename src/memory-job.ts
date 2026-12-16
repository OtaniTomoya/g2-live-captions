import { documentCredential, type Settings } from './config'
import { importText } from './files'
import type { Row } from './memory-extract'
import { entry } from './memory-merge'
import { safeItem } from './memory-store'
import { workerJob } from './worker-job'

export async function readImport(file: File, signal: AbortSignal, settings: Settings) {
  if (!/\.(?:csv|md|markdown)$/i.test(file.name)) throw Error('format')
  const { body: source } = await importText(file, signal)
  if (documentCredential(source, settings)) throw Error('credential')
  const rows = await workerJob<Row[] | string>(
    () => new Worker(new URL('./memory-worker.ts', import.meta.url), { type: 'module' }),
    { source, format: /\.csv$/i.test(file.name) ? 'csv' : 'md' },
    signal,
  )
  signal.throwIfAborted()
  if (typeof rows === 'string') throw Error(rows)
  return rows.map((row) => {
    const item = entry(...row)
    safeItem(item, settings)
    return item
  })
}
