export type Point = { x: number; y: number; width: number; height: number }
export function childIndex() {
  for (let i = 0; i < window.parent.length; i++) if (window.parent.frames[i] === window) return i
  throw Error()
}
export function frameGuard(at: (index: number) => Window | null = (i) => window.frames[i] ?? null) {
  let bound: HTMLIFrameElement | undefined
  return (index: number, focus: boolean, point?: Point) => {
    const target = at(index)
    if (!target) throw Error()
    const frame = Array.from(document.querySelectorAll('iframe')).find((f) => f.contentWindow === target)
    if (
      !frame ||
      (bound && frame !== bound) ||
      !frame.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }) ||
      frame.closest('[hidden],[inert],[aria-hidden=true]')
    )
      throw Error()
    // Rect dimensions alone do not reveal rotation or reflection.
    for (let node: HTMLElement | null = frame; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      for (const prop of ['transform', 'rotate', 'scale', 'offset-path', 'perspective']) {
        const value = style.getPropertyValue(prop)
        if (value && value !== 'none') throw Error()
      }
      const zoom = style.getPropertyValue('zoom')
      if (zoom && zoom !== 'normal' && zoom !== '1') throw Error()
      if (
        node === frame &&
        [style.paddingTop, style.paddingLeft, style.paddingBottom, style.paddingRight].some(
          (value) => parseFloat(value) > 0,
        )
      )
        throw Error()
    }
    const rect = frame.getBoundingClientRect()
    if (
      !rect.width ||
      !rect.height ||
      Math.abs(rect.width - frame.offsetWidth) > 1 ||
      Math.abs(rect.height - frame.offsetHeight) > 1
    )
      throw Error()
    if (point && (point.width !== frame.clientWidth || point.height !== frame.clientHeight)) throw Error()
    const x = rect.left + (point ? frame.clientLeft + point.x : rect.width / 2)
    const y = rect.top + (point ? frame.clientTop + point.y : rect.height / 2)
    if (document.elementFromPoint(x, y) !== frame) throw Error()
    bound = frame
    if (focus) {
      frame.focus({ preventScroll: true })
      if (document.activeElement !== frame) throw Error()
    }
  }
}
