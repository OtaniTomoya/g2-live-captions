import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { WEBDAV_ORIGINS } from '../src/providers'
import { type VaultNote, vaultMarkdown } from '../src/vault'
import { submitWebdav } from '../src/webdav-submit'

const origin = 'https://dav.example.org'
const hosts = WEBDAV_ORIGINS as Set<string>
const revision = crypto.randomUUID()
const settings = SettingsSchema.parse({
  ...DEFAULT_SETTINGS,
  webdav: { origin, revision, apiKey: 'g2dav_' + 'x'.repeat(43) },
})
const note: VaultNote = {
  id: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  speech: '架空の会話',
  created: 123,
  incomplete: false,
}
const markdown = vaultMarkdown(note, settings)!
const request = {
  settings,
  revision,
  note,
  markdown,
  signal: new AbortController().signal,
  active: () => true,
  verify: async () => true,
  readOnly: false,
}
let db: AppDB
beforeEach(async () => {
  hosts.add(origin)
  vi.stubGlobal('origin', 'https://app.example.org')
  db = new AppDB(crypto.randomUUID())
  await db.vault.add(note)
})
afterEach(async () => {
  hosts.clear()
  vi.unstubAllGlobals()
  await db.delete()
})
it.each(['first', 'afterHead', 'afterPut', 'afterRead', 'deleted', 'replaced', 'changed', 'wipe', 'success'] as const)(
  'checks approval before each operation %s',
  async (kind) => {
    let valid = kind !== 'first'
    const network = vi.fn(async (_url: string, i: RequestInit) => {
      if (i.method === 'HEAD') {
        if (kind === 'afterHead') valid = false
        if (kind === 'deleted') await db.vault.delete(note.id)
        if (kind === 'changed') await db.vault.update(note.id, { speech: '変更' })
        if (kind === 'wipe') await db.deletion.add({ id: crypto.randomUUID(), scope: 'all' })
        if (kind === 'replaced')
          await db.vault.update(note.id, {
            webdav: { attempt: crypto.randomUUID(), status: 'unknown', started: 1, revision },
          })
        return new Response(null, { status: 404 })
      }
      if (i.method === 'PUT') {
        if (kind === 'afterPut') valid = false
        return new Response(null, { status: 201 })
      }
      if (kind === 'afterRead') valid = false
      return new Response(markdown)
    })
    vi.stubGlobal('fetch', network)
    const result = await submitWebdav(db, { ...request, verify: async () => valid })
    const expected =
      kind === 'first'
        ? []
        : kind === 'afterPut'
          ? ['HEAD', 'PUT']
          : ['success', 'afterRead'].includes(kind)
            ? ['HEAD', 'PUT', 'GET']
            : ['HEAD']
    expect(network.mock.calls.map(([, i]) => i.method)).toEqual(expected)
    if (kind === 'deleted') expect(await db.vault.count()).toBe(0)
    if (kind === 'success') expect(result).toBe('verified')
    else expect(result).not.toBe('verified')
    if (kind === 'afterPut' || kind === 'afterRead') expect(result).toBe('unknown')
  },
)
it.each(['same', 'different', 'missing', 'lost'] as const)(
  'verifies an uncertain write with GET only %s',
  async (kind) => {
    const network = vi.fn(async (_url: string, i: RequestInit) => {
      if (i.method === 'HEAD') return new Response(null, { status: 404 })
      if (i.method === 'PUT' || kind === 'lost') throw Error()
      return new Response(kind === 'same' ? markdown : '違う', { status: kind === 'missing' ? 404 : 200 })
    })
    vi.stubGlobal('fetch', network)
    expect(await submitWebdav(db, request)).toBe('unknown')
    const saved = (await db.vault.get(note.id))!
    expect(saved.webdav?.status).toBe('unknown')
    const result = await submitWebdav(db, { ...request, note: saved, readOnly: true })
    expect(network.mock.calls.map(([, i]) => i.method)).toEqual(['HEAD', 'PUT', 'GET'])
    expect(network.mock.calls[2]![1].body).toBeUndefined()
    if (kind === 'same') expect(result).toBe('matched')
    else {
      expect(result).toBe(kind === 'missing' ? 'missingFile' : kind === 'different' ? 'different' : 'unchecked')
      expect((await db.vault.get(note.id))?.webdav).toEqual(saved.webdav)
    }
  },
)
it('arbitrates between two views while keeping the GitHub receipt intact', async () => {
  const github = { attempt: crypto.randomUUID(), status: 'created' as const, started: 1, revision: crypto.randomUUID() }
  await db.vault.update(note.id, { github })
  const network = vi.fn(async () => new Response(null, { status: 200 }))
  vi.stubGlobal('fetch', network)
  const results = await Promise.all([submitWebdav(db, request), submitWebdav(db, request)])
  expect(results.sort()).toEqual(['changed', 'conflict'])
  expect(network).toHaveBeenCalledTimes(1)
  expect((await db.vault.get(note.id))?.github).toEqual(github)
})

it.each(['late404', 'changedConnection', 'large', 'extra', 'staleLarge', 'streamFailure'] as const)(
  'checks late or oversized verification results %s',
  async (kind) => {
    const receipt = { attempt: crypto.randomUUID(), revision, started: 123, status: 'unknown' as const }
    await db.vault.update(note.id, { webdav: receipt })
    let current = true
    const newer = { ...receipt, attempt: crypto.randomUUID(), status: 'verified' as const }
    const network = vi.fn(async () => {
      if (kind === 'late404' || kind === 'staleLarge') await db.vault.update(note.id, { webdav: newer })
      if (kind === 'changedConnection') current = false
      if (kind === 'late404' || kind === 'changedConnection') return new Response(null, { status: 404 })
      if (kind === 'streamFailure')
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(Error())
            },
          }),
        )
      return new Response(markdown + 'x'.repeat(kind === 'extra' ? 1 : 150000))
    })
    vi.stubGlobal('fetch', network)
    const status = await submitWebdav(db, {
      ...request,
      readOnly: true,
      note: { ...note, webdav: receipt },
      verify: async () => current,
    })
    expect(status).toBe(kind === 'large' || kind === 'extra' ? 'different' : 'unchecked')
    expect(network).toHaveBeenCalledTimes(1)
    expect((await db.vault.get(note.id))?.webdav).toEqual(kind === 'late404' || kind === 'staleLarge' ? newer : receipt)
  },
)

import { OBSIDIAN_ORIGINS } from '../src/providers'

it.each(['obsidian', 'webdav'] as const)(
  'keeps concurrent remote receipts distinct when %s loses a response',
  async (lost) => {
    const peers = OBSIDIAN_ORIGINS as Set<string>
    const peer = 'https://notes.example.org'
    peers.add(peer)
    try {
      const token = 'g2obs_' + 'z'.repeat(43)
      const both = { ...request, settings: { ...settings, obsidian: { origin: peer, apiKey: token, revision } } }
      const network = vi.fn(async (url: string, init: RequestInit) => {
        const obs = url.startsWith(peer + '/')
        if (init.method === 'HEAD') return new Response(null, { status: 404 })
        if (init.method === 'GET') return new Response(markdown)
        if ((obs ? 'obsidian' : 'webdav') === lost) throw Error()
        return new Response(null, { status: obs ? 204 : 201 })
      })
      vi.stubGlobal('fetch', network)
      const other = lost === 'webdav' ? 'obsidian' : 'webdav'
      expect(await Promise.all([submitWebdav(db, both, lost), submitWebdav(db, both, other)])).toEqual([
        'unknown',
        'verified',
      ])
      const row = (await db.vault.get(note.id))!
      expect(row[lost]?.status).toBe('unknown')
      expect(row[other]?.status).toBe('verified')
      expect(row[lost]?.attempt).not.toBe(row[other]?.attempt)
      const before = network.mock.calls.length
      const read = { ...both, readOnly: true, note: { ...row, [lost]: undefined } }
      expect(await submitWebdav(db, read, lost)).toBe('cancelled')
      expect(network).toHaveBeenCalledTimes(before)
      expect(await submitWebdav(db, { ...read, note: row }, lost)).toBe('matched')
      expect(network.mock.calls.slice(before).map(([, i]) => i.method)).toEqual(['GET'])
      const saved = await db.vault.get(note.id)
      expect(saved?.[other]).toEqual(row[other])
      expect(saved?.[lost]?.status).toBe('matched')
      for (const [url, init] of network.mock.calls) {
        const obs = url.startsWith(peer + '/')
        expect(url).toBe((obs ? peer + '/vault/G2/' : origin + '/vault/') + 'G2-' + note.id + '.md')
        expect(new Headers(init.headers).get('Authorization')).toBe(
          obs ? 'Bearer ' + token : 'Basic ' + btoa('g2:' + settings.webdav!.apiKey),
        )
      }
    } finally {
      peers.clear()
    }
  },
)
