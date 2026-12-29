// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { HOME_ASSISTANT_ORIGINS } from '../src/providers'
import { $, byText, click, configured, harness, ion, top } from './helpers/ui'

const origins = HOME_ASSISTANT_ORIGINS as Set<string>
const site = 'https://home.example.invalid'
const token = [
  btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
  btoa(JSON.stringify({ iss: '0'.repeat(32), iat: 1700000000, exp: 2000000000 })).replace(/=/g, ''),
  'A'.repeat(43),
].join('.')
afterEach(() => {
  vi.restoreAllMocks()
  origins.delete(site)
  vi.unstubAllGlobals()
})
async function control(alarm = false, climate = false) {
  vi.stubGlobal('origin', 'https://app.example.invalid')
  origins.add(site)
  const entity = climate ? 'climate.example' : alarm ? 'alarm_control_panel.example' : 'lock.example'
  const state = climate ? 'heat' : alarm ? 'armed_home' : 'locked'
  const attributes = climate
    ? { temperature: 20, min_temp: 10, max_temp: 28, supported_features: 1 }
    : alarm
      ? { code_format: 'number' }
      : {}
  const label = '玄関'
  const home = {
    origin: site,
    apiKey: token,
    revision: crypto.randomUUID(),
    devices: [{ entity, label, enabled: true }],
  }
  const h = await harness(configured({ home }))
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect($('[data-testid="nav-ha"]')).toBeTruthy())
  await click($('[data-testid="nav-ha"]'))
  const request = vi.fn(async (_url: string, init: RequestInit) =>
    init.method === 'POST'
      ? Response.json([{ secret: 'untrusted' }])
      : Response.json({ entity_id: entity, state, attributes }),
  )
  vi.stubGlobal('fetch', request)
  const action = climate ? '目標温度を変更' : alarm ? '警戒を解除' : '解錠する'
  await click(byText('状態を確認'))
  await vi.waitFor(() => expect(top().textContent).toContain(action))
  await click(byText(action))
  expect(top().textContent).toContain('玄関（' + entity + '）')
  expect(top().textContent).toContain(site)
  expect(request).toHaveBeenCalledTimes(1)
  await ion($('ion-checkbox[data-home-agree]'), 'ionChange', { checked: true })
  return { request, h }
}
it('waits for explicit lock confirmation and reports the observed state', async () => {
  const { request } = await control()
  await click(byText('確認して実行'))
  await vi.waitFor(() => expect(top().textContent).toContain('再取得時の状態は施錠済み'))
  expect(top().textContent).not.toContain('untrusted')
  expect(request).toHaveBeenCalledTimes(4)
  expect(request).toHaveBeenNthCalledWith(
    3,
    site + '/api/services/lock/unlock',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ entity_id: 'lock.example' }) }),
  )
})
it('dismisses pending unlock on background', async () => {
  const { request } = await control()
  window.dispatchEvent(new Event('pagehide'))
  await vi.waitFor(() => expect(top().textContent).not.toContain('確認して実行'))
  expect(request).toHaveBeenCalledTimes(1)
})
it('clears the PIN on submission and never stores it', async () => {
  const { request, h } = await control(true)
  const field = $('ion-input[label="警報コード"]') as HTMLIonInputElement
  await ion(field, 'ionInput', { value: '01230572' })
  await click(byText('確認して実行'))
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4))
  expect(request).toHaveBeenNthCalledWith(
    3,
    site + '/api/services/alarm_control_panel/alarm_disarm',
    expect.objectContaining({ body: JSON.stringify({ entity_id: 'alarm_control_panel.example', code: '01230572' }) }),
  )
  expect(field.value).toBe('')
  expect(JSON.stringify(h.kv.data) + top().textContent).not.toContain('01230572')
})
it('expires an unused confirmation and clears the PIN', async () => {
  const timers = vi.spyOn(window, 'setTimeout')
  const { request } = await control(true)
  const field = $('ion-input[label="警報コード"]') as HTMLIonInputElement
  field.value = '0042'
  await ion(field, 'ionInput', { value: '0042' })
  const expire = timers.mock.calls.find(([, ms]) => ms === 60000)?.[0]
  if (typeof expire !== 'function') throw Error('missing expiration')
  expire()
  await vi.waitFor(() => expect(top().textContent).not.toContain('確認して実行'))
  expect(field.value).toBe('')
  expect(request).toHaveBeenCalledTimes(1)
})
it('warns on return after an interrupted POST and requires a new acknowledgement', async () => {
  const { request } = await control()
  request.mockImplementationOnce(async () =>
    Response.json({ entity_id: 'lock.example', state: 'locked', attributes: {} }),
  )
  request.mockImplementationOnce(async () => {
    window.dispatchEvent(new Event('pagehide'))
    return Response.json([])
  })
  await click(byText('確認して実行'))
  await vi.waitFor(() => expect(top().textContent).toContain('状態を確認'))
  expect(top().textContent).toContain('再操作の前に Home Assistant')
  await click(byText('状態を確認'))
  await vi.waitFor(() => expect(top().textContent).toContain('解錠する'))
  await click(byText('解錠する'))
  await click(byText('確認して実行'))
  expect(request).toHaveBeenCalledTimes(4)
})

it('shows the observed thermostat target when the server has not applied the request yet', async () => {
  const { request } = await control(false, true)
  await ion($('ion-input[label="目標温度"]'), 'ionInput', { value: '23' })
  await click(byText('確認して実行'))
  await vi.waitFor(() => expect(top().textContent).toContain('再取得時の状態は暖房（設定温度 20）'))
  expect(request).toHaveBeenCalledTimes(4)
})
