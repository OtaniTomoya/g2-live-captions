// @vitest-environment happy-dom
import assert from 'node:assert/strict'
import { expect, it, vi } from 'vitest'
import { controls, position } from '../extension/controls'
import { bindDeck, service } from '../extension/site'
import { source } from '../extension/source'
import { presenterSocketUrl, SLIDE_WORKERS, slideSocketUrl } from '../src/providers'

it('binds only a known presentation and permanently revokes after navigation', () => {
  for (const base of [
    'docs.google.com/presentation/u/0/d/demo/present',
    'www.canva.com/design/example/demo/view',
    'example.sharepoint.com/sites/demo/_layouts/15/Doc.aspx?sourcedoc=demo',
    'onedrive.live.com/edit.aspx?resid=test',
  ]) {
    const url = new URL('https://' + base)
    assert(service(url.href))
    const variants = [
      'http://' + base,
      'https://x@' + base,
      'https://x.invalid/' + base,
      'https://' + base.replace(url.host, url.host + '.invalid'),
      'https://' + base.replace(url.host, url.host + ':8443'),
      'https://' + url.host + '/settings',
    ]
    for (const v of variants) assert.equal(service(v), undefined)
  }

  for (const [a, b, c] of [
    [
      'https://docs.google.com/presentation/d/deckA/present',
      '#slide=id.p2',
      'https://docs.google.com/presentation/d/deckB/present',
    ],
    ['https://www.canva.com/design/deckA/view', '#32', 'https://www.canva.com/design/deckB/view'],
    [
      'https://example.sharepoint.com/_layouts/15/Doc.aspx?sourcedoc=deckA',
      '',
      'https://example.sharepoint.com/_layouts/15/Doc.aspx?sourcedoc=deckB',
    ],
    ['https://onedrive.live.com/edit.aspx?resid=deckA', '', 'https://onedrive.live.com/edit.aspx?resid=deckB'],
  ] as const) {
    const bound = bindDeck(a)
    bound.check(a + b)
    assert.throws(() => bound.check(c))
    assert.throws(() => bound.check(a))
    const other = bindDeck(a)
    other.revoke()
    assert.throws(() => other.check(a))
    assert.throws(() => bindDeck(a).check(a + '#unexpected'))
  }
})
it('checks direction, visibility, identity, deck, page, notes and deadline before a single click', () => {
  document.body.innerHTML = '<div>1 / 3</div><button aria-label="次へ">↓</button><section>話題</section>'
  const counter = document.querySelector('div')!,
    next = document.querySelector('button')!,
    notes = document.querySelector('section')!
  for (const el of [counter, next, notes]) {
    el.checkVisibility = () => true
    el.getBoundingClientRect = () => new DOMRect(1, 1, 30, 30)
  }
  vi.spyOn(document, 'elementFromPoint').mockReturnValue(next)
  let ok = true,
    clicks = 0
  const c = controls(() => assert(ok))
  next.onclick = () => clicks++
  c.pick('counter', counter)
  for (const name of ['次へ', '次のスライド', 'Next slide', 'Next']) {
    next.setAttribute('aria-label', name)
    assert.throws(() => c.pick('previous', next))
    c.pick('next', next)
  }
  for (const name of ['前へ', '前のスライド', 'Previous slide', 'Previous']) {
    next.setAttribute('aria-label', name)
    assert.throws(() => c.pick('next', next))
    controls(() => assert(ok)).pick('previous', next)
  }
  for (const name of ['Delete slide', 'Next meeting', '次の資料', 'Previous slide and close', '共有']) {
    next.setAttribute('aria-label', name)
    for (const direction of ['previous', 'next'] as const) assert.throws(() => c.pick(direction, next))
  }
  next.setAttribute('aria-label', '次へ')
  c.pick('next', next)
  c.pick('notes', notes)
  const initial = c.snapshot()
  assert.deepEqual(initial, { page: 1, total: 3, notes: '話題' })
  const act = () => c.move(initial, 1, Date.now() + 1000)
  assert.equal(act().kind, 'sent')
  notes.innerText = 'changed'
  assert.equal(act().kind, 'skipped')
  notes.innerText = '話題'
  counter.textContent = '2 / 3'
  notes.innerText = 'second'
  assert.equal(act().kind, 'skipped')
  counter.textContent = '1 / 3'
  notes.innerText = '話題'
  assert.throws(() => c.move(initial, 1, Date.now()))
  next.disabled = true
  assert.throws(act)
  next.disabled = false
  const form = document.createElement('form')
  form.id = 'unrelated'
  document.body.append(form)
  next.setAttribute('form', form.id)
  assert.throws(act)
  next.removeAttribute('form')
  const other = next.cloneNode(true)
  document.body.append(other)
  assert.throws(act)
  document.body.removeChild(other)
  vi.mocked(document.elementFromPoint).mockReturnValue(counter)
  assert.throws(act)
  vi.spyOn(document, 'elementFromPoint').mockReturnValue(next)
  ok = false
  assert.throws(act)
  ok = true
  next.replaceWith(other)
  assert.throws(c.snapshot)
  assert.throws(act)
  assert.equal(clicks, 1)
  vi.restoreAllMocks()
  document.body.replaceChildren()
  for (const raw of ['Slide 2 of 3', 'スライド ２／３', '2/3']) assert.equal(position(raw).page, 2)
  for (const raw of ['0/3', '4/3', '1/10001', '1/3 4/5', '2:35']) assert.throws(() => position(raw))
})
it('requires a confirmed total for page-only counters and rejects disagreements', () => {
  expect(position('２', 4)).toEqual({ page: 2, total: 4 })
  expect(() => position('2')).toThrow()
  expect(() => position('2 of 5', 4)).toThrow()
  expect(() => position('5', 4)).toThrow()
})
it('keeps local file notes out of the document and checks permission before sending', async () => {
  const messages: object[] = []
  const raw = { page: 1, total: 2, notes: '' }
  const slides = source(
    async <T>(msg: object) => {
      messages.push(msg)
      return ('delta' in msg ? { kind: 'skipped', slide: { ...raw, page: 2 } } : raw) as T
    },
    2,
    ['private1', 'private2'],
  )
  const controller = new AbortController()
  const { signal } = controller
  const first = await slides.read(signal)
  expect(first.notes).toBe('private1')
  const guard = { allowed: () => true, expiresAt: Date.now() + 10000 }
  await expect(slides.move(first, 1, signal, { ...guard, allowed: () => false })).rejects.toThrow()
  await expect(slides.move(first, 1, signal, { ...guard, expiresAt: Date.now() })).rejects.toThrow()
  expect(await slides.move(first, 1, signal, guard)).toEqual({
    kind: 'skipped',
    slide: { page: 2, total: 2, notes: 'private2' },
  })
  controller.abort()
  await expect(slides.move(first, 1, signal, guard)).rejects.toThrow()
  expect(messages).toEqual([
    { kind: 'read' },
    { kind: 'prepare' },
    { kind: 'move', delta: 1, expected: raw, until: expect.any(Number) },
  ])
})
it('uses the dedicated relay for the extension without relaxing the phone origin rule', () => {
  const workers = SLIDE_WORKERS as Set<string>
  const original = [...workers]
  try {
    workers.clear()
    expect(presenterSocketUrl()).toBeUndefined()
    workers.add('https://slides.example.invalid')
    expect(presenterSocketUrl()).toBe('wss://slides.example.invalid/slides')
    expect(slideSocketUrl()).toBeUndefined()
    workers.add('https://other.invalid')
    expect(presenterSocketUrl()).toBeUndefined()
    workers.clear()
    workers.add('https://api.openai.com')
    expect(presenterSocketUrl()).toBeUndefined()
  } finally {
    workers.clear()
    for (const value of original) workers.add(value)
  }
})

it('does not authorize an operation after a suspended document wakes to an ended session', async () => {
  let allowed = true
  const calls: object[] = []
  const slides = source(async <T>(msg: object) => {
    calls.push(msg)
    allowed = false
    return true as T
  }, 3)
  await expect(
    slides.move({ page: 1, total: 3, notes: '' }, 1, new AbortController().signal, {
      allowed: () => allowed,
      expiresAt: Date.now() + 5000,
    }),
  ).rejects.toThrow()
  expect(calls).toEqual([{ kind: 'prepare' }])
})
it('never associates the previous note with an advanced counter while a transition is in progress', () => {
  const counter = document.createElement('div'),
    notes = document.createElement('div')
  for (const el of [counter, notes]) {
    document.body.append(el)
    el.checkVisibility = () => true
    el.getBoundingClientRect = () => new DOMRect(1, 1, 30, 30)
  }
  counter.innerText = '1/3'
  notes.innerText = '最初'
  const c = controls(() => {})
  c.pick('counter', counter)
  c.pick('notes', notes)
  expect(c.snapshot().notes).toBe('最初')
  counter.innerText = '2/3'
  expect(c.snapshot()).toEqual({ page: 2, total: 3, notes: '' })
  expect(c.snapshot().notes).toBe('')
  notes.innerText = '次の話題'
  expect(c.snapshot().notes).toBe('次の話題')
  document.body.replaceChildren()
})
it('holds a note that arrives before its page number until the counter advances', () => {
  const counter = document.createElement('div'),
    notes = document.createElement('div')
  for (const el of [counter, notes]) {
    document.body.append(el)
    el.checkVisibility = () => true
    el.getBoundingClientRect = () => new DOMRect(1, 1, 30, 30)
  }
  counter.innerText = '1/3'
  notes.innerText = 'A'
  const c = controls(() => {})
  c.pick('counter', counter)
  c.pick('notes', notes)
  expect(c.snapshot().notes).toBe('A')
  notes.innerText = 'B'
  expect(c.snapshot().notes).toBe('')
  counter.innerText = '2/3'
  expect(c.snapshot().notes).toBe('B')
  expect(c.snapshot().notes).toBe('B')
  document.body.replaceChildren()
})
