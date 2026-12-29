// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { $, byText, click, harness, ion, top } from './helpers/ui'

const token = 'synthetic|' + 'k'.repeat(36)
const vin = 'B'.repeat(17)
const now = Date.now() - 600000
const sample = {
  vin,
  charge_state: { timestamp: now, battery_level: 64, battery_range: 200 },
  vehicle_state: { timestamp: now, locked: true },
  drive_state: { timestamp: now, latitude: 1, longitude: 2 },
  name: 'secret',
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function setup() {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect($('[data-testid="nav-tessie"]')).toBeTruthy())
  await click($('[data-testid="nav-tessie"]'))
  await click(byText('車両情報を入力'))
  const fetch = vi.fn(async () => Response.json(sample))
  vi.stubGlobal('fetch', fetch)
  await ion($('ion-input[label="車台番号（VIN）"]'), 'ionInput', { value: vin })
  await ion($('ion-input[label="Tessie アクセストークン"]'), 'ionInput', { value: token })
  await click(byText('車両の状態を取得'))
  expect(fetch).not.toHaveBeenCalled()
  await ion($('ion-checkbox'), 'ionChange', { checked: true })
  return { fetch, h }
}
it('discards private fields, displays a bounded snapshot and clears it on background', async () => {
  const { fetch, h } = await setup()
  await click(byText('車両の状態を取得'))
  await vi.waitFor(() => expect(top().textContent).toContain('322 km'))
  expect(top().textContent).toContain('施錠済み')
  expect(top().textContent).toContain('5分以上前')
  for (const secret of [token, vin, 'secret', 'latitude'])
    expect(top().textContent + JSON.stringify(h.kv.data)).not.toContain(secret)
  window.dispatchEvent(new Event('pagehide'))
  await vi.waitFor(() => expect(top().textContent).not.toContain('322 km'))
  expect(fetch).toHaveBeenCalledTimes(1)
})
it('discards the response if the page closes', async () => {
  const { fetch } = await setup()
  fetch.mockImplementationOnce(async () => {
    window.dispatchEvent(new Event('pagehide'))
    return Response.json(sample)
  })
  await click(byText('車両の状態を取得'))
  await vi.waitFor(() => expect(top().textContent).toContain('車両情報を入力'))
  expect(top().textContent).not.toContain('施錠済み')
})
it('expires the editor even when the cleanup timer was delayed', async () => {
  const { fetch } = await setup()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300001)
  await click(byText('車両の状態を取得'))
  expect(fetch).not.toHaveBeenCalled()
  expect(top().textContent).toContain('車両情報を入力')
})
it('clears the previous snapshot on a failed refresh', async () => {
  const { fetch } = await setup()
  await click(byText('車両の状態を取得'))
  await vi.waitFor(() => expect(top().textContent).toContain('322 km'))
  fetch.mockImplementationOnce(async () => new Response(vin + token, { status: 401 }))
  await click(byText('状態を更新'))
  await vi.waitFor(() => expect(top().textContent).toContain('トークンと権限'))
  for (const value of ['322 km', token, vin]) expect(top().textContent).not.toContain(value)
})
it('evaluates sample age at retrieval even on later renders', async () => {
  const { fetch, h } = await setup()
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const timestamp = start - 299000
  fetch.mockImplementationOnce(async () =>
    Response.json({
      ...sample,
      charge_state: { ...sample.charge_state, timestamp },
      vehicle_state: { ...sample.vehicle_state, timestamp },
    }),
  )
  await click(byText('車両の状態を取得'))
  await vi.waitFor(() => expect(top().textContent).toContain('322 km'))
  expect(top().textContent).not.toContain('5分以上前')
  clock.mockReturnValue(start + 2000)
  await h.env.store.refreshSessions()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(top().textContent).not.toContain('5分以上前')
})
