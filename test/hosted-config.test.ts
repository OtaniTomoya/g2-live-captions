import { afterEach, expect, it, vi } from 'vitest'
import { editRecordEndpoint, newSttRecord, validateSttRecord } from '../src/config'
import {
  AGENT_ORIGINS,
  agentBases,
  allowedSearx,
  isAllowedOrigin,
  networkWhitelist,
  SEARXNG_ORIGINS,
  SPEECH_SERVERS,
  speechOrigin,
  sttPresets,
  WHITELIST,
} from '../src/providers'
import { sdkTarget } from '../src/stt/deepgram'

const set = SPEECH_SERVERS as Set<string>
const target = 'https://speech.example.invalid'
const here = 'https://app.example.invalid'
afterEach(() => {
  set.clear()
  vi.unstubAllGlobals()
})
it.each([
  ...WHITELIST.map((x) => x.replace('wss:', 'https:')),
  here,
  here + ':8443',
  target + '.',
  target + '/v1',
  target + '?key=example',
  target + '#test',
  'http://speech.example.invalid',
  'https://user@speech.example.invalid',
])('rejects %s', (origin) => {
  vi.stubGlobal('origin', here)
  set.add(origin)
  expect(speechOrigin()).toBeUndefined()
  expect(sttPresets().some((p) => p.id === 'hosted')).toBe(false)
})
it('pins the origin and credentials', () => {
  vi.stubGlobal('origin', here)
  set.add(target)
  expect(isAllowedOrigin(target, 'llm')).toBe(false)
  expect(networkWhitelist()).toContain(target)
  const r = editRecordEndpoint(newSttRecord('hosted', 'id'), target + '/v1', 'fixture-hosted')
  expect(validateSttRecord(r)).toEqual([])
  expect(sdkTarget(r)).toBeNull()
  for (const other of sttPresets().filter((x) => x.id !== 'hosted')) {
    expect(validateSttRecord({ ...r, presetId: other.id })).not.toEqual([])
    expect(validateSttRecord(editRecordEndpoint(r, other.baseUrl, 'fixture-hosted'))).not.toEqual([])
  }
  set.add('https://two.invalid')
  expect(validateSttRecord(r)).not.toEqual([])
})
it.each([SEARXNG_ORIGINS, AGENT_ORIGINS.hermes])('rejects a shared host', (other) => {
  vi.stubGlobal('origin', here)
  set.add(target)
  const alias = target + ':8443'
  const hosts = other as Set<string>
  hosts.add(alias)
  try {
    expect(speechOrigin()).toBeUndefined()
    expect(allowedSearx(alias)).toBe(false)
    expect(agentBases('hermes')).not.toContain(alias + '/v1')
  } finally {
    hosts.delete(alias)
  }
})
