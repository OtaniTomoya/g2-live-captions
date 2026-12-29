// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { $, byText, click, harness, ion, top } from './helpers/ui'

const token = 'synthetic|' + 'k'.repeat(36)
const vin = 'B'.repeat(17)
const now = Date.now() - 1000
const sample = {
  vin,
  charge_state: { timestamp: now, battery_level: 64, battery_range: 200 },
  vehicle_state: { timestamp: now, locked: true, is_user_present: false },
  drive_state: { timestamp: now, shift_state: 'P', speed: 0, latitude: 1, longitude: 2 },
  state: 'online',
  access_type: 'OWNER',
  in_service: false,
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
it.each(['AAAAAA', 'BBBBBB'])('checks unlock confirmation with %s', async (suffix) => {
  const { fetch } = await setup()
  await click(byText('車両の状態を取得'))
  await vi.waitFor(() => expect(top().textContent).toContain('322 km'))
  await click(byText('解錠'))
  await click(byText('確認して送信'))
  expect(fetch).toHaveBeenCalledTimes(1)
  for (const box of top().querySelectorAll('ion-checkbox')) await ion(box, 'ionChange', { checked: true })
  await ion($('ion-input[label="車台番号の末尾6文字"]'), 'ionInput', { value: suffix })
  fetch
    .mockImplementationOnce(async () => Response.json(sample))
    .mockImplementationOnce(async () => Response.json({ result: true }))
  await click(byText('確認して送信'))
  await vi.waitFor(() =>
    expect(top().textContent).toContain(suffix === 'BBBBBB' ? '成功を返しました' : '送信しませんでした'),
  )
  expect(fetch).toHaveBeenCalledTimes(suffix === 'BBBBBB' ? 3 : 1)
  expect(top().textContent).not.toContain('322 km')
})
it.each(['before', 'after'])('clears the page when interrupted %s dispatch', async (stage) => {
  const { fetch } = await setup()
  await click(byText('車両の状態を取得'))
  await vi.waitFor(() => expect(top().textContent).toContain('322 km'))
  await click(byText('解錠'))
  for (const box of top().querySelectorAll('ion-checkbox')) await ion(box, 'ionChange', { checked: true })
  await ion($('ion-input[label="車台番号の末尾6文字"]'), 'ionInput', { value: vin.slice(-6) })
  if (stage === 'after') fetch.mockImplementationOnce(async () => Response.json(sample))
  fetch.mockImplementationOnce(async () => {
    window.dispatchEvent(new Event('pagehide'))
    return Response.json(stage === 'before' ? sample : { result: true })
  })
  await click(byText('確認して送信'))
  await vi.waitFor(() => expect(top().textContent).toContain('車両情報を入力'))
  await click(byText('車両情報を入力'))
  expect(top().textContent).not.toContain('322 km')
  expect(top().textContent).not.toContain('成功を返しました')
  expect(fetch).toHaveBeenCalledTimes(stage === 'before' ? 2 : 3)
})
it('requests a refresh instead of confirming an expired observation', async () => {
  const { fetch } = await setup()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 89000)
  await click(byText('車両の状態を取得'))
  await vi.waitFor(() => expect(top().textContent).toContain('322 km'))
  clock.mockReturnValue(now + 91000)
  await click(byText('解錠'))
  expect(top().textContent).toContain('状態を更新してください')
  expect(top().textContent).not.toContain('確認して送信')
  expect(fetch).toHaveBeenCalledTimes(1)
})
