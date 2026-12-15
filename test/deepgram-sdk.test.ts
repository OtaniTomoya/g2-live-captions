import { describe, expect, it, vi } from 'vitest'

const ctor = vi.fn()
vi.mock('@deepgram/sdk', () => ({
  DeepgramClient: class {
    constructor(opts: unknown) {
      ctor(opts)
    }
  },
}))

const { createClient, sdkTarget } = await import('../src/stt/deepgram')
const { editRecordEndpoint, newSttRecord } = await import('../src/config')

describe('SDK client construction', () => {
  it('passes exactly the bound key and the same-origin base URL, nothing else', () => {
    const r = editRecordEndpoint(newSttRecord('deepgram', 'x'), 'wss://api.deepgram.com/v1', 'test-key-dg-1234')
    const t = sdkTarget(r)
    expect(t).not.toBeNull()
    createClient(t!)
    expect(ctor).toHaveBeenCalledWith({ apiKey: 'test-key-dg-1234', baseUrl: 'wss://api.deepgram.com' })
  })
})
