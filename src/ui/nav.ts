import type { VNode } from 'preact'
import { type Env, mountPage, type Nav, type Tab, unmountPage } from './env'

/**
 * One `ion-nav` per tab; pages are Preact roots mounted into `.ion-page` elements and pushed
 * onto the selected tab's nav (iOS push/pop animation + swipe back come from Ionic). Pages
 * removed by the nav are unmounted. Without Ionic (unit tests) the same API stacks plain
 * elements, showing only the top one.
 */
interface IonNavLike extends HTMLElement {
  push?(el: HTMLElement): Promise<boolean>
  pop?(): Promise<boolean>
  getPrevious?(): ReturnType<HTMLIonNavElement['getPrevious']>
  popTo?: HTMLIonNavElement['popTo']
  popToRoot?(): Promise<boolean>
  setRoot?(el: HTMLElement): Promise<boolean>
}

interface IonTabsLike extends HTMLElement {
  select?(tab: string): Promise<boolean>
}

const transitions = new WeakSet<HTMLElement>()
export function inTransition(page: HTMLElement | null) {
  const nav = page?.closest('ion-nav')
  if (!nav || !transitions.has(nav)) return false
  // Ionic 9 skips DidChange on an exception but resets its internal flag.
  return (nav as HTMLElement & { isTransitioning?: boolean }).isTransitioning !== false
}

export interface TabNav extends Nav {
  topPage(): HTMLElement | undefined
  reset(): void
  attach(tab: Tab, el: HTMLElement, root: VNode): void
  attachTabs(el: HTMLElement): void
  onTabChange(tab: Tab): void
}

export function createTabNav(getEnv: () => Env): TabNav {
  const navs = new Map<Tab, { el: IonNavLike; pages: HTMLElement[] }>()
  let tabsEl: IonTabsLike | null = null
  let tab: Tab = 'home'
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const fn of [...listeners]) fn()
  }

  const sweep = (entry: { el: IonNavLike; pages: HTMLElement[] }) => {
    // Ionic removes popped pages from the DOM; unmount their Preact trees.
    entry.pages = entry.pages.filter((p) => {
      if (p.isConnected) return true
      unmountPage(p)
      return false
    })
  }

  const fallbackShow = (entry: { el: IonNavLike; pages: HTMLElement[] }) => {
    entry.pages.forEach((p, i) => {
      p.hidden = i !== entry.pages.length - 1
    })
  }

  const self: TabNav = {
    topPage: () => navs.get(tab)?.pages.at(-1),
    reset() {
      // Each page is an independent Preact root, including pages behind the current one.
      for (const entry of navs.values()) {
        for (const page of entry.pages.splice(0)) unmountPage(page)
      }
      navs.clear()
      tabsEl = null
      tab = 'home'
    },
    attach(t, el, root) {
      const nav = el as IonNavLike
      const page = mountPage(root, { ...getEnv(), stackTab: t })
      const entry = { el: nav, pages: [page] }
      navs.set(t, entry)
      nav.addEventListener('ionNavWillChange', (e) => {
        if (e.target === nav) transitions.add(nav)
      })
      nav.addEventListener('ionNavDidChange', (e) => {
        if (e.target !== nav) return
        transitions.delete(nav)
        sweep(entry)
      })
      if (typeof nav.setRoot === 'function') void nav.setRoot(page)
      else nav.append(page)
    },
    attachTabs(el) {
      tabsEl = el as IonTabsLike
    },
    current: () => tab,
    onTabChange(t) {
      tab = t
      notify()
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    push(vnode) {
      const entry = navs.get(tab)
      if (!entry) return
      const page = mountPage(vnode, { ...getEnv(), stackTab: tab })
      entry.pages.push(page)
      if (typeof entry.el.push === 'function') void entry.el.push(page)
      else {
        entry.el.append(page)
        fallbackShow(entry)
      }
    },
    pop(page) {
      const entry = page === undefined ? navs.get(tab) : [...navs.values()].find((n) => n.pages.at(-1) === page)
      if (!entry || entry.pages.length <= 1) return
      const nav = entry.el
      if (page && nav.getPrevious && nav.popTo) {
        // Target the preceding view even if a Back gesture reaches it first.
        void nav
          .getPrevious()
          .then((previous) => {
            if (previous && previous.element === entry.pages.at(-2) && entry.pages.at(-1) === page && page.isConnected)
              return nav.popTo?.(previous)
          })
          .catch(() => undefined)
      } else if (typeof nav.pop === 'function') void nav.pop()
      else {
        const p = entry.pages.pop()
        if (p) {
          p.remove()
          unmountPage(p)
        }
        fallbackShow(entry)
      }
    },
    popToRoot(t = tab) {
      const entry = navs.get(t)
      if (!entry || entry.pages.length <= 1) return
      if (typeof entry.el.popToRoot === 'function') void entry.el.popToRoot()
      else {
        for (const p of entry.pages.splice(1)) {
          p.remove()
          unmountPage(p)
        }
        fallbackShow(entry)
      }
    },
    selectTab(t) {
      if (tabsEl && typeof tabsEl.select === 'function') void tabsEl.select(t)
      self.onTabChange(t)
    },
  }
  return self
}
