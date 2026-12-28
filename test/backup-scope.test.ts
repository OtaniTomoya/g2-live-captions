import 'fake-indexeddb/auto'
import { expect, it } from 'vitest'
import { backupScope } from '../src/backup-scope'
import { AppDB } from '../src/db'

it('requires an explicit backup decision for every store in the installed schema', async () => {
  const db = new AppDB(crypto.randomUUID())
  try {
    await db.open()
    expect(db.tables.map((table) => table.name).sort()).toEqual(Object.keys(backupScope).sort())
    expect(
      Object.entries(backupScope)
        .filter(([, policy]) => policy === 'projection')
        .map(([name]) => name)
        .sort(),
    ).toEqual([
      'cards',
      'cues',
      'folders',
      'minutes',
      'modes',
      'notes',
      'recapSettings',
      'recaps',
      'segments',
      'sessions',
      'tasks',
    ])
  } finally {
    await db.delete()
  }
})
