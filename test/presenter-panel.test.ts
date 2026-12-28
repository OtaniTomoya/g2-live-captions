// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import html from '../extension/index.html?raw'

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('../extension/source', async (original) => ({
  ...(await original<typeof import('../extension/source')>()),
  channel: () => request,
}))
vi.mock('../src/providers', () => ({ presenterSocketUrl: () => 'wss://slides.example.invalid/slides' }))
it('registers the displayed preview only on confirmation and releases it on stop', async () => {
  const template = document.createElement('template')
  template.innerHTML = html
  document.body.append(template.content.querySelector('main')!)
  const disconnect = vi.fn()
  const connect = vi.fn(() => ({ disconnect, onDisconnect: { addListener: vi.fn() } }))
  vi.stubGlobal('chrome', { tabs: { connect }, runtime: { getManifest: () => ({}) } })
  const read = { page: 1, total: 3, notes: '' }
  let note = '最初'
  request.mockImplementation(async ({ kind }) => {
    if (kind === 'setup') return 'Canva'
    if (kind === 'pick') return true
    if (kind === 'preview') return { ...read, notes: note }
    if (kind === 'read') return read
    throw Error()
  })
  const button = (id: string) => document.querySelector<HTMLButtonElement>('#' + id)!
  try {
    location.hash = '#12/doc/owner'
    await import('../extension/panel')
    expect(connect).toHaveBeenCalledWith(12, { documentId: 'doc', name: 'owner' })
    document.querySelector<HTMLInputElement>('input[value=screen]')!.click()
    button('go').click()
    await vi.waitFor(() => expect(button('capture').hidden).toBe(false))
    button('capture').click()
    await vi.waitFor(() => expect(button('save').hidden).toBe(false))
    note = '変更後'
    button('save').click()
    button('capture').click()
    await vi.waitFor(() => expect(button('preview').textContent).toContain(note))
    button('go').click()
    await vi.waitFor(() => expect(button('secret').hidden).toBe(false))
    expect(button('preview').textContent).toBe('最初')
    expect(request.mock.calls.filter(([msg]) => msg.kind === 'preview')).toHaveLength(2)
    button('stop').click()
    expect(disconnect).toHaveBeenCalledOnce()
    expect(button('preview').textContent).toBe('')
    expect(button('save').onclick).toBeNull()
  } finally {
    vi.unstubAllGlobals()
    document.body.replaceChildren()
  }
})
