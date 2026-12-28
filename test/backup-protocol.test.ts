import { expect, it } from 'vitest'
import { backupCredentialSchema, backupRecoverySchema } from '../src/backup-protocol'
import { browserKey } from '../src/browser-protocol'

it('keeps browser, backup and recovery credentials mutually exclusive', () => {
  const schemas = [browserKey, backupCredentialSchema, backupRecoverySchema]
  for (const [index, prefix] of ['g2br_', 'g2bc_', 'g2bk_'].entries()) {
    const example = prefix + 'abcdefgh'.repeat(5) + 'abA'
    for (const [i, schema] of schemas.entries()) expect(schema.safeParse(example).success).toBe(i === index)
  }
})
