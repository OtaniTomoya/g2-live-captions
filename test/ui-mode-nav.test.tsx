// @vitest-environment happy-dom
import { createAnimation, initialize } from '@ionic/core/components'
import { defineCustomElement } from '@ionic/core/components/ion-nav.js'
import { expect, it, vi } from 'vitest'
import { disabled, harness, ion } from './helpers/ui'

it.each(['none', 'complete', 'cancel'])(
  'closes just the copy and preserves unsaved edits with Ionic Back (%s)',
  async (back) => {
    initialize({ mode: 'ios', animated: false })
    defineCustomElement()
    const h = await harness()
    h.env.nav.selectTab('settings')
    const nav = h.root.querySelector<HTMLIonNavElement>('ion-tab[data-tab="settings"] ion-nav')!
    const active = async () => (await nav.getActive())?.element
    const open = async (selector: string) => {
      const page = await active()
      page!.querySelector<HTMLElement>(selector)!.click()
      await vi.waitFor(async () => {
        const next = await active()
        expect(!!next && next !== page && next.isConnected).toBe(true)
      })
    }
    await vi.waitFor(async () => expect((await active())?.querySelector('[data-testid="nav-modes"]')).toBeTruthy())
    await open('[data-testid="nav-modes"]')
    await open('[data-mode="conversation"]')
    const original = (await active())!
    await ion(original.querySelector<HTMLElement>('[data-field="noSave"]')!, 'ionChange', { checked: true })
    await open('[data-testid="duplicate-mode"]')
    const copy = (await active())!
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const save = h.env.store.saveMode
    vi.spyOn(h.env.store, 'saveMode').mockImplementationOnce(async (m) => {
      await gate
      return save(m)
    })
    const finishSave = async () => {
      release()
      await vi.waitFor(() => expect(h.overlays.toasts[0]?.tone).toBe('success'))
    }
    copy.querySelector<HTMLElement>('[data-testid="save-mode"]')!.click()
    if (back === 'none') await finishSave()
    else if (back === 'complete') expect(await nav.pop({ viewIsReady: finishSave })).toBe(true)
    else {
      // A swipe released before Ionic receives its animation automatically cancels.
      expect(
        await nav.pop({
          animated: true,
          progressAnimation: true,
          animationBuilder: () => createAnimation().addElement(copy).duration(1),
          viewIsReady: finishSave,
        }),
      ).toBe(false)
    }
    // Queue a page behind any navigation triggered by the save.
    await nav.push(document.createElement('div'))
    expect((await nav.getPrevious())?.element === original).toBe(true)
    expect(disabled(original.querySelector<HTMLElement>('[data-testid="save-mode"]')!)).toBe(false)
  },
)
