import { z } from 'zod'

const digest = z.string().regex(/^[0-9a-f]{64}$/)
const receipt = z.strictObject({ remote: digest, version: digest, event: z.uuidv4() })
const report = z.strictObject({ list: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), removed: z.array(receipt).max(100) })
export function deletionEvent(input: unknown, list: string, remote: string, version: string) {
  const result = report.safeParse(input)
  if (!result.success || result.data.list !== list) return null
  const { removed } = result.data
  if (
    new Set(removed.map((row) => row.remote)).size !== removed.length ||
    new Set(removed.map((row) => row.event)).size !== removed.length
  )
    return null
  return removed.find((row) => row.remote === remote && row.version === version)?.event ?? null
}
