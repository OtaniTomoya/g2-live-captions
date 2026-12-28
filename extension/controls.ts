export type Binding = 'counter' | 'previous' | 'next' | 'notes'
const buttons = 'button,[role="button"]'
const visible = (el: HTMLElement) => {
  if (
    !el.isConnected ||
    el.closest('[hidden],[inert],[aria-hidden="true"],a,form') ||
    !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  )
    throw Error()
  const rect = el.getBoundingClientRect()
  if (
    !rect.width ||
    !rect.height ||
    rect.right <= 0 ||
    rect.bottom <= 0 ||
    rect.left >= innerWidth ||
    rect.top >= innerHeight
  )
    throw Error()
}
export function position(raw: string, total?: number) {
  if (total !== undefined && /^[1-9]\d{0,4}$/.test(raw.normalize('NFKC').trim())) raw += '/' + total
  const match = /^(?:slide\s*|スライド\s*)?([1-9]\d{0,4})\s*(?:\/|of|／)\s*([1-9]\d{0,4})(?:\s*枚)?$/i.exec(
    raw.normalize('NFKC').trim(),
  )
  if (
    !match ||
    (total !== undefined && Number(match[2]) !== total) ||
    Number(match[1]) > Number(match[2]) ||
    Number(match[2]) > 10000
  )
    throw Error()
  return { page: Number(match[1]), total: Number(match[2]) }
}
function label(el: HTMLElement) {
  return (el.getAttribute('aria-label') || el.title || el.innerText).trim()
}
export function controls(assertOwner: () => void, total?: number) {
  const picks = new Map<Binding, () => HTMLElement>()
  function pick(kind: Binding, target: HTMLElement) {
    assertOwner()
    const el = kind === 'previous' || kind === 'next' ? target.closest<HTMLElement>(buttons) : target
    if (
      !el ||
      el === document.body ||
      el === document.documentElement ||
      el.closest('input,select,textarea,[contenteditable=true]')
    )
      throw Error()
    visible(el)
    const action = kind === 'previous' || kind === 'next'
    const name = action ? label(el) : ''
    if (kind === 'previous' && !/^(?:previous(?: slide)?|前へ|前のスライド|前のページ)$/i.test(name)) throw Error()
    if (kind === 'next' && !/^(?:next(?: slide)?|次へ|次のスライド|次のページ)$/i.test(name)) throw Error()
    const resolve = () => {
      assertOwner()
      if (action) {
        if (
          !el.matches('button,div[role="button"],span[role="button"]') ||
          el.closest('label,summary,[form],[popovertarget],[commandfor]') ||
          el.isContentEditable
        )
          throw Error()
        const matches = Array.from(document.querySelectorAll<HTMLElement>(buttons)).filter((b) => label(b) === name)
        if (label(el) !== name || matches.length !== 1 || matches[0] !== el) throw Error()
      }
      visible(el)
      return el
    }
    if (kind === 'counter') position(el.innerText, total)
    for (const [key, get] of picks) if (key !== kind && get() === el) throw Error()
    resolve()
    picks.set(kind, resolve)
  }
  function snapshot(preview = false) {
    const counter = picks.get('counter')?.()
    if (!counter) throw Error()
    picks.get('previous')?.()
    picks.get('next')?.()
    const notes = preview ? (picks.get('notes')?.().innerText ?? '') : ''
    if (notes.length > 4096) throw Error()
    const current = position(counter.innerText, total)
    return { ...current, notes }
  }
  function move(expected: ReturnType<typeof snapshot>, delta: 1 | -1, until: number) {
    const actual = snapshot()
    if (expected.total !== actual.total) throw Error()
    if (expected.page !== actual.page || expected.notes !== actual.notes)
      return { kind: 'skipped', slide: actual } as const
    const button = picks.get(delta === 1 ? 'next' : 'previous')?.()
    if (
      !button ||
      button.matches(':disabled,[aria-disabled=true]') ||
      actual.page + delta < 1 ||
      actual.page + delta > actual.total
    )
      throw Error()
    const rect = button.getBoundingClientRect()
    if (!button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) throw Error()
    assertOwner()
    if (!Number.isFinite(until) || Date.now() >= until) throw Error()
    button.click()
    return { kind: 'sent' } as const
  }
  function center(delta: number) {
    const button = picks.get(delta === 1 ? 'next' : 'previous')?.()
    if (!button) throw Error()
    const rect = button.getBoundingClientRect()
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, width: innerWidth, height: innerHeight }
  }
  return { pick, snapshot, move, center }
}
