import { expect, it } from 'vitest'
import { homeState } from '../src/home-state'

const sample = (entity_id: string, state = 'on', attributes: Record<string, unknown> = {}) =>
  homeState(entity_id, { entity_id, state, attributes })
it.each([
  'calendar.private',
  'camera.room',
  'lock.all',
  'script.none',
  'switch.room/../a',
  'light.one?token=2',
  'group.all',
  'light.demo#all',
  'light.洗面所',
  'light.a\n',
  'switch.a,b',
  'switch.test.other',
])('rejects %s', (id) => {
  expect(sample(id)).toBeUndefined()
})
it.each(['light', 'fan', 'switch', 'media_player', 'script'])('discards server text for %s', (domain) => {
  const data = sample(domain + '.demo', 'on', {
    friendly_name: 'not displayed',
    access_token: 'private',
    supported_features: 1,
  })
  expect(data).toEqual({ domain, state: 'on', sensitive: domain === 'script', features: 1 })
})
it.each(['garage', 'gate', 'door', 'window', 'unknown', undefined])('protects %s covers', (device_class) => {
  expect(sample('cover.demo', 'closed', { device_class })?.sensitive).toBe(true)
})
it('rejects wrong id, grouped devices, unrecognized states and unavailable devices', () => {
  expect(homeState('light.a', { entity_id: 'light.b', state: 'on', attributes: {} })).toBeUndefined()
  expect(sample('light.a', 'on', { entity_id: ['light.b'] })).toBeUndefined()
  expect(sample('light.a', 'locked')).toBeUndefined()
  expect(sample('lock.a', 'unavailable')).toBeUndefined()
  expect(sample('lock.a', 'locked')?.sensitive).toBe(true)
  expect(sample('alarm_control_panel.a', 'armed_home')?.sensitive).toBe(true)
  expect(sample('climate.a', 'heat')?.sensitive).toBe(false)
})
