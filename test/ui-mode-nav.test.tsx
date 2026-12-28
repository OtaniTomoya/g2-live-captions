// @vitest-environment happy-dom
import { createAnimation, initialize } from '@ionic/core/components'
import { defineCustomElement } from '@ionic/core/components/ion-nav.js'
import { describe, expect, it, vi } from 'vitest'
import { newCustomMode } from '../src/modes'
import { disabled, harness, ion } from './helpers/ui'

describe.each(['save', 'delete'])('Ionic mode editor on %s', (action) => {
  it.each(['none', 'complete', 'cancel', 'failed', 'late failure'])(
    'preserves the preceding editor with Back (%s)',
    async (back) => {
      initialize({ mode: 'ios', animated: false })
      defineCustomElement()
      const h = await harness()
      const saving = action === 'save'
      if (!saving) await h.store.saveMode(newCustomMode('custom', 10))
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
      if (saving) await open('[data-mode="conversation"]')
      const original = (await active())!
      if (saving) {
        await vi.waitFor(() => expect(original.querySelector('[data-field="noSave"]')).toBeTruthy())
        await ion(original.querySelector<HTMLElement>('[data-field="noSave"]')!, 'ionChange', { checked: true })
      }
      await open(saving ? '[data-testid="duplicate-mode"]' : '[data-mode="custom"]')
      const editor = (await active())!
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      if (saving) {
        const save = h.env.store.saveMode
        vi.spyOn(h.env.store, 'saveMode').mockImplementationOnce(async (...args) => {
          await gate
          return save(...args)
        })
      } else {
        const del = h.env.store.deleteMode
        vi.spyOn(h.env.store, 'deleteMode').mockImplementationOnce(async (id) => {
          await gate
          return del(id)
        })
      }
      const finishWrite = async () => {
        release()
        await vi.waitFor(() => expect(h.overlays.toasts[0]?.message).toBe(saving ? '保存しました' : '削除しました'))
      }
      editor.querySelector<HTMLElement>(`[data-testid="${action}-mode"]`)!.click()
      await vi.waitFor(() => expect(disabled(editor.querySelector<HTMLElement>('[data-field="name"]')!)).toBe(true))
      if (back === 'failed' || back === 'late failure') {
        await expect(
          nav.pop({
            viewIsReady: async () => {
              if (back === 'late failure') await finishWrite()
              throw new Error('failed')
            },
          }),
        ).rejects.toThrow('failed')
        if (back === 'late failure') {
          // A failed transition clears Ionic's queue, including the request to close this editor.
          expect((await active()) === editor).toBe(true)
          if (saving) {
            expect(disabled(editor.querySelector<HTMLElement>('[data-testid="save-mode"]')!)).toBe(true)
            expect(editor.querySelector('[data-testid="delete-mode"]')).toBeTruthy()
          } else expect(editor.textContent).toContain('このモードは削除されました')
          expect(await nav.pop()).toBe(true)
        } else await finishWrite()
      } else if (back === 'none') await finishWrite()
      else if (back === 'complete') expect(await nav.pop({ viewIsReady: finishWrite })).toBe(true)
      else {
        // A swipe released before Ionic receives its animation automatically cancels.
        expect(
          await nav.pop({
            animated: true,
            progressAnimation: true,
            animationBuilder: () => createAnimation().addElement(editor).duration(1),
            viewIsReady: finishWrite,
          }),
        ).toBe(false)
      }
      // Queue a page behind any navigation triggered by the operation.
      await nav.push(document.createElement('div'))
      expect((await nav.getPrevious())?.element === original).toBe(true)
      if (!saving) expect(await h.db.modes.get('custom')).toBeUndefined()
      else expect(disabled(original.querySelector<HTMLElement>('[data-testid="save-mode"]')!)).toBe(false)
    },
  )
})

it.each(['during', 'cancel'])('reports a transcript failure once with Ionic Back (%s)', async (when) => {
  initialize({ mode: 'ios', animated: false })
  defineCustomElement()
  const storage = await import('../src/db')
  const { session } = await import('./helpers/lifecycle')
  const h = await harness()
  await h.db.sessions.add({ ...session('editing'), endedAt: 300 })
  await h.store.refreshSessions()
  h.env.nav.selectTab('sessions')
  const nav = h.root.querySelector<HTMLIonNavElement>('ion-tab[data-tab="sessions"] ion-nav')!
  async function control(selector: string) {
    return vi.waitFor(async () => {
      const el = (await nav.getActive())?.element?.querySelector<HTMLElement>(selector)
      expect(el).toBeTruthy()
      return el!
    })
  }
  ;(await control('[data-session=editing]')).click()
  ;(await control('[data-testid=edit-transcript]')).click()
  const save = await control('[data-testid=save-transcript]')
  const page = save.closest('.ion-page')!
  let fail!: () => void
  vi.spyOn(storage, 'saveTranscript').mockImplementationOnce(
    () =>
      new Promise<never>((_, reject) => {
        fail = () => reject(new Error('private'))
      }),
  )
  save.click()
  await vi.waitFor(() => expect(disabled(save)).toBe(true))
  if (when === 'during') {
    let notices = 0
    expect(
      await nav.pop({
        viewIsReady: async () => {
          fail()
          await vi.waitFor(() => expect(disabled(save)).toBe(false))
          notices = h.overlays.toasts.filter((t) => t.message.includes('保存できませんでした')).length
        },
      }),
    ).toBe(true)
    expect(notices).toBe(1)
  } else {
    expect(
      await nav.pop({
        animated: true,
        progressAnimation: true,
        animationBuilder: () => createAnimation().addElement(page).duration(1),
      }),
    ).toBe(false)
    fail()
    await vi.waitFor(() =>
      expect(page.querySelector('ion-footer [role=alert]')?.textContent).toContain('保存できませんでした'),
    )
    expect(h.overlays.toasts).toHaveLength(0)
  }
})
