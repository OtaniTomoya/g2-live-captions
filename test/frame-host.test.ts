// @vitest-environment happy-dom
import type { Window as TestWindow } from 'happy-dom'
import { expect, it, vi } from 'vitest'
import { frameGuard } from '../extension/frame-host'
import { sharePoint } from '../extension/frames'

it('only offers the grant on a SharePoint document', () => {
  expect(sharePoint('https://example.sharepoint.com/sites/a/_layouts/15/Doc.aspx?sourcedoc=abc')).toBe(true)
  for (const value of [
    'https://onedrive.live.com/edit.aspx?resid=x',
    'https://powerpoint.office.com/p/powerpointframe.aspx?WOPISrc=x',
    'https://example.sharepoint.com/_layouts/15/Doc.aspx?sourcedoc=x&SOURCEDOC=y',
  ])
    expect(sharePoint(value)).toBe(false)
})
it('focuses the selected visible child without clicks and rejects overlays and replacement', () => {
  const frame = document.createElement('iframe')
  const settings = (window as unknown as TestWindow).happyDOM.settings
  const wasEnabled = settings.enableIframePageLoading
  settings.enableIframePageLoading = true
  document.body.append(frame)
  settings.enableIframePageLoading = wasEnabled
  const focus = vi.spyOn(frame, 'focus')
  const click = vi.spyOn(frame, 'click')
  frame.getBoundingClientRect = () => new DOMRect(10, 10, 300, 200)
  Object.defineProperties(frame, {
    offsetWidth: { value: 300 },
    offsetHeight: { value: 200 },
    clientWidth: { value: 300 },
    clientHeight: { value: 200 },
    clientTop: { value: 0 },
    clientLeft: { value: 0 },
  })
  const visible = vi.spyOn(frame, 'checkVisibility').mockReturnValue(true)
  const hit = vi.spyOn(document, 'elementFromPoint').mockReturnValue(frame)
  try {
    const guard = frameGuard(() => frame.contentWindow)
    guard(0, true)
    expect(focus).toHaveBeenCalledOnce()
    expect(click).not.toHaveBeenCalled()
    const point = { x: 12, y: 25, width: 300, height: 200 }
    guard(0, false, point)
    expect(hit).toHaveBeenCalledWith(22, 35)
    hit.mockReturnValue(document.body)
    expect(() => guard(0, false, point)).toThrow()
    hit.mockReturnValue(frame)
    visible.mockReturnValue(false)
    expect(() => guard(0, false, point)).toThrow()
    visible.mockReturnValue(true)
    for (const el of [frame, document.body]) {
      el.style.transform = 'rotate(180deg)'
      expect(() => guard(0, false, point)).toThrow()
      el.style.removeProperty('transform')
    }
    guard(0, false, point)
    frame.remove()
    expect(() => guard(0, false, point)).toThrow()
  } finally {
    document.body.style.removeProperty('transform')
    vi.restoreAllMocks()
    document.body.replaceChildren()
  }
})
