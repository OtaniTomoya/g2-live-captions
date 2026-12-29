// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it } from 'vitest'
import { saveSettings } from '../src/config'
import { session } from './helpers/lifecycle'
import { configured, harness } from './helpers/ui'

const revision = crypto.randomUUID()
const owner = { user: 'usr_test', key: 'key_demo', scope: 'read' as const }
const apiKey = 'ck_live_' + 'z'.repeat(32)
async function setup() {
  const h = await harness(configured({ chesly: { apiKey, owner, revision } }))
  const store = h.store.forScreens(() => true)
  const { modes, settings } = store.get()
  const mode = modes.find((m) => m.id === 'conversation')!
  const grant = {
    mode: mode.id,
    name: mode.name,
    revision,
    consent: crypto.randomUUID(),
    accounts: [{ id: 'acct_one', network: 'email' }],
  }
  await store.setInboxes(settings, mode, grant, () => true)
  const snapshot = store.get().modes.find((m) => m.id === mode.id)!
  const id = crypto.randomUUID()
  const live = { mode: snapshot, id, persisted: true, phase: 'live' as const }
  await h.db.sessions.add({ ...session(id), modeId: mode.id, endedAt: null, inboxConsent: grant.consent })
  const check = () => store.verifyChesly(settings, live)
  expect(await check()).toBe(true)
  return { h, live, check, grant, store, settings }
}
it.each(['mode', 'consent', 'account', 'session', 'end', 'connection', 'privacy', 'all'])(
  'rejects a cross-view change to %s',
  async (change) => {
    const { h, live, check, grant, settings } = await setup()
    if (change === 'mode') await h.db.modes.delete(live.mode.id)
    if (change === 'consent')
      await h.db.modes.update(live.mode.id, { inboxes: { ...grant, consent: crypto.randomUUID() } })
    if (change === 'account')
      await h.db.modes.update(live.mode.id, {
        inboxes: { ...grant, accounts: [{ id: 'acct_other', network: 'email' }] },
      })
    if (change === 'session') await h.db.sessions.delete(live.id)
    if (change === 'end') await h.db.sessions.update(live.id, { endedAt: 100 })
    if (change === 'connection') await saveSettings(h.kv, { ...settings, chesly: null })
    if (change === 'privacy' || change === 'all') await h.db.deletion.put({ scope: change, id: 'other' })
    expect(await check()).toBe(false)
  },
)
it('requires the same permission for transient conversations and blocks startup', async () => {
  const { h, live, store, settings } = await setup()
  const transient = { ...live, persisted: false }
  await h.db.sessions.delete(live.id)
  expect(await store.verifyChesly(settings, null)).toBe(true)
  expect(await store.verifyChesly(settings, transient)).toBe(true)
  expect(await store.verifyChesly(settings, { ...transient, phase: 'starting' })).toBe(false)
  await h.db.modes.update(live.mode.id, { inboxes: undefined })
  expect(await store.verifyChesly(settings, transient)).toBe(false)
})
