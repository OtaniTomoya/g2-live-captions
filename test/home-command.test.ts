import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { DASHBOARD_ORIGINS, HOME_ASSISTANT_ORIGINS } from '../src/providers'

const origin = 'https://home.example.invalid'
const token = [
  btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
  btoa(JSON.stringify({ iss: '0'.repeat(32), iat: 1700000000, exp: 2000000000 })).replace(/=/g, ''),
  'A'.repeat(43),
].join('.')
const entity = 'light.desk'
const data = { entity_id: entity, state: 'on', attributes: { friendly_name: 'never expose' } }
const opts = () => ({
  origin,
  token,
  entity,
  settings: SettingsSchema.parse(DEFAULT_SETTINGS),
  current: () => true,
  verify: async () => true,
  signal: new AbortController().signal,
})
const get = vi.fn(async () => Response.json(data))
beforeEach(() => {
  ;(HOME_ASSISTANT_ORIGINS as Set<string>).add(origin)
  vi.stubGlobal('origin', 'https://app.example.invalid')
  vi.stubGlobal('fetch', get)
})
afterEach(() => {
  for (const set of [HOME_ASSISTANT_ORIGINS, DASHBOARD_ORIGINS]) (set as Set<string>).delete(origin)
  vi.unstubAllGlobals()
  get.mockReset()
  vi.useRealTimers()
})

import { choices } from '../src/home-actions'
import { inspect, payload } from '../src/home-command'
import { homeState } from '../src/home-state'

function source() {
  const revision = crypto.randomUUID()
  const o = opts()
  o.settings.home = { origin, apiKey: token, revision, devices: [{ entity, label: '机', enabled: true }] }
  return { ...o, revision }
}
async function review(s = source()) {
  const result = await inspect(s)
  if (!('send' in result)) throw Error('review failed')
  return result
}
it('sends exactly once after a new read and checks the device again', async () => {
  const r = await review()
  const answer = r.send({ index: 0 })
  expect(await r.send({ index: 0 })).toBe('expired')
  expect(await answer).toMatchObject({ state: 'on' })
  expect(get).toHaveBeenCalledTimes(4)
  expect(get).toHaveBeenNthCalledWith(
    3,
    origin + '/api/services/light/turn_off',
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      body: JSON.stringify({ entity_id: entity }),
    }),
  )
})
it.each(['expired', 'hidden', 'disabled', 'changed', 'features', 'revoked', 'clock'])(
  'never posts when %s',
  async (reason) => {
    const s = source()
    const r = await review(s)
    if (reason === 'hidden') s.current = () => false
    if (reason === 'disabled') s.settings.home!.devices[0]!.enabled = false
    if (reason === 'changed') get.mockImplementationOnce(async () => Response.json({ ...data, state: 'off' }))
    if (reason === 'features')
      get.mockImplementationOnce(async () => Response.json({ ...data, attributes: { supported_features: 1 } }))
    if (reason === 'revoked') {
      let checks = 0
      s.verify = async () => ++checks < 3
    }
    if (reason === 'expired' || reason === 'clock')
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + (reason === 'clock' ? -10000 : 70000))
    expect(await r.send({ index: 0 })).toBe('expired')
    expect(get).toHaveBeenCalledTimes(reason === 'changed' || reason === 'features' || reason === 'revoked' ? 2 : 1)
    vi.restoreAllMocks()
  },
)
it.each(['failure', 'rejected', 'post-read'])('does not repeat an ambiguous request on %s', async (reason) => {
  const r = await review()
  get.mockImplementationOnce(async () => Response.json(data))
  if (reason === 'failure') get.mockRejectedValueOnce(Error('secret'))
  if (reason === 'rejected') get.mockImplementationOnce(async () => new Response('secret', { status: 403 }))
  if (reason === 'post-read')
    get.mockImplementationOnce(async () => Response.json([])).mockRejectedValueOnce(Error('secret'))
  expect(await r.send({ index: 0 })).toBe('uncertain')
  expect(await r.send({ index: 0 })).toBe('expired')
  expect(get).toHaveBeenCalledTimes(reason === 'post-read' ? 4 : 3)
})
function make(domain: string, state: string, attributes: Record<string, unknown> = {}) {
  const entity_id = domain + '.test'
  const d = homeState(entity_id, { entity_id, state, attributes })
  if (!d) throw Error()
  return d
}
it.each([
  ['light', 'on', 0, 'turn_off'],
  ['switch', 'off', 0, 'turn_on'],
  ['fan', 'on', 16, 'turn_off'],
  ['fan', 'off', 32, 'turn_on'],
  ['lock', 'unlocked', 0, 'lock'],
  ['lock', 'locked', 0, 'unlock'],
  ['script', 'off', 0, 'turn_on'],
  ['media_player', 'paused', 16384, 'media_play'],
  ['media_player', 'playing', 1, 'media_pause'],
  ['cover', 'open', 2, 'close_cover'],
  ['cover', 'closed', 1, 'open_cover'],
  ['cover', 'opening', 8, 'stop_cover'],
  ['alarm_control_panel', 'disarmed', 2, 'alarm_arm_away'],
  ['alarm_control_panel', 'armed_home', 0, 'alarm_disarm'],
] as const)('offers only a supported %s action for %s', (domain, state, supported_features, service) => {
  expect(choices(make(domain, state, { supported_features })).map((x) => x.service)).toEqual([service])
  if (supported_features) expect(choices(make(domain, state))).toEqual([])
})
it('limits temperature to valid targets and modes', () => {
  const d = make('climate', 'heat', {
    min_temp: 10,
    max_temp: 28,
    temperature: 20,
    target_temp_step: 0.5,
    supported_features: 1,
    hvac_modes: ['heat', 'off'],
  })
  expect(payload('climate.test', d, { index: 0 })).toEqual({
    service: 'set_hvac_mode',
    fields: { entity_id: 'climate.test', hvac_mode: 'off' },
  })
  for (const temperature of ['10x', '9', '20', '15.3', '29', ''])
    expect(payload('climate.test', d, { index: 1, temperature })).toBeUndefined()
  expect(payload('climate.test', d, { index: 1, temperature: '21.5' })?.fields.temperature).toBe(21.5)
})
it('accepts an alarm PIN only for the required service', () => {
  const d = make('alarm_control_panel', 'armed_away', { code_format: 'number' })
  for (const code of ['', '12a', '1\n2'])
    expect(payload('alarm_control_panel.test', d, { index: 0, code })).toBeUndefined()
  expect(payload('alarm_control_panel.test', d, { index: 0, code: '0001' })?.fields.code).toBe('0001')
  expect(payload(entity, make('light', 'on'), { index: 0, code: '0001' })?.fields).not.toHaveProperty('code')
})
it('does not issue a command if the deadline passes during the final storage check', async () => {
  const s = source()
  const r = await review(s)
  let checks = 0
  s.verify = async () => {
    if (++checks === 3) vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000)
    return true
  }
  try {
    expect(await r.send({ index: 0 })).toBe('expired')
    expect(get).toHaveBeenCalledTimes(2)
  } finally {
    vi.restoreAllMocks()
  }
})
it('refuses a copied credential as an alarm code', async () => {
  const s = source()
  s.entity = 'alarm_control_panel.example'
  s.settings.home!.devices[0]!.entity = s.entity
  const alarm = async () =>
    Response.json({ entity_id: s.entity, state: 'armed_home', attributes: { code_format: 'text' } })
  get.mockImplementationOnce(alarm).mockImplementationOnce(alarm)
  s.settings.search.tavily.apiKey = 'example-stored-key'
  const r = await review(s)
  expect(await r.send({ index: 0, code: s.settings.search.tavily.apiKey })).toBe('invalid')
  expect(get).toHaveBeenCalledTimes(2)
})

it('rejects a state that changed and returned to its original value', async () => {
  get.mockImplementationOnce(async () => Response.json({ ...data, last_changed: '2026-01-01T00:00:00+00:00' }))
  const r = await review()
  get.mockImplementationOnce(async () => Response.json({ ...data, last_changed: '2026-01-01T00:00:10+00:00' }))
  expect(await r.send({ index: 0 })).toBe('expired')
  expect(get).toHaveBeenCalledTimes(2)
})
it('allows opening a partly open cover but rejects movement since confirmation', async () => {
  const s = source()
  s.entity = 'cover.demo'
  s.settings.home!.devices[0]!.entity = s.entity
  const cover = (current_position: number) =>
    Response.json({ entity_id: s.entity, state: 'open', attributes: { supported_features: 11, current_position } })
  get.mockImplementationOnce(async () => cover(40)).mockImplementationOnce(async () => cover(90))
  const r = await review(s)
  expect(choices(r.device).map((x) => x.service)).toEqual(['open_cover', 'close_cover'])
  expect(await r.send({ index: 0 })).toBe('expired')
  expect(get).toHaveBeenCalledTimes(2)
})
it('handles lock formats without evaluating a server regex or applying alarm rules', () => {
  const attributes = { code_format: '^\\d{4}$', hvac_modes: false, current_position: 'irrelevant' }
  const lock = make('lock', 'locked', attributes)
  expect(choices(lock)[0]?.service).toBe('unlock')
  expect(payload('lock.test', lock, { index: 0 })).toBeUndefined()
  expect(payload('lock.test', lock, { index: 0, code: '0123' })).toEqual({
    service: 'unlock',
    fields: { entity_id: 'lock.test', code: '0123' },
  })
  expect(
    homeState('alarm_control_panel.test', {
      entity_id: 'alarm_control_panel.test',
      state: 'disarmed',
      attributes: { code_format: attributes.code_format },
    }),
  ).toBeUndefined()
})
it.each([
  ['opening', 'opening', 45, 11, true],
  ['closing', 'closing', 35, 11, true],
  ['opening', 'closing', 45, 11, false],
  ['opening', 'opening', 30, 11, false],
  ['opening', 'opening', 45, 3, false],
  ['closing', 'closed', 0, 11, false],
] as const)(
  'stops only continued movement %s to %s at %i with flags %i',
  async (first, next, position, features, allowed) => {
    const s = source()
    s.entity = 'cover.demo'
    s.settings.home!.devices[0]!.entity = s.entity
    const sample = (state: string, current_position: number, supported_features: number) =>
      Response.json({ entity_id: s.entity, state, attributes: { current_position, supported_features } })
    get
      .mockImplementationOnce(async () => sample(first, 40, 11))
      .mockImplementationOnce(async () => sample(next, position, features))
    const r = await review(s)
    const result = await r.send({ index: 0 })
    if (allowed)
      expect(get).toHaveBeenNthCalledWith(
        3,
        origin + '/api/services/cover/stop_cover',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ entity_id: s.entity }) }),
      )
    else {
      expect(result).toBe('expired')
      expect(get).toHaveBeenCalledTimes(2)
    }
  },
)
