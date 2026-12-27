import {
  AudioEvent,
  type EvenHubEvent,
  evenHubEventFromJson,
  List_ItemEvent,
  MenuItemClickEvent,
  OsEventTypeList,
  Sys_ItemEvent,
  Text_ItemEvent,
} from '@evenrealities/even_hub_sdk'
import { describe, expect, it } from 'vitest'
import { ringRelease, toLensInput } from '../src/glasses/input'

const text = (eventType?: number): EvenHubEvent => ({
  textEvent: new Text_ItemEvent(eventType === undefined ? {} : { eventType }),
})
const sys = (eventType?: number): EvenHubEvent => ({
  sysEvent: new Sys_ItemEvent(eventType === undefined ? {} : { eventType }),
})

describe('toLensInput (SPEC §2, §5.4)', () => {
  it('missing eventType = CLICK (text, sys)', () => {
    expect(toLensInput(text())).toEqual({ kind: 'gesture', gesture: { kind: 'click' } })
    expect(toLensInput(sys())).toEqual({ kind: 'gesture', gesture: { kind: 'click' } })
  })

  it('maps scroll, double click and long-press start', () => {
    expect(toLensInput(text(OsEventTypeList.CLICK_EVENT))?.kind).toBe('gesture')
    expect(toLensInput(text(OsEventTypeList.SCROLL_TOP_EVENT))).toEqual({
      kind: 'gesture',
      gesture: { kind: 'scrollUp' },
    })
    expect(toLensInput(sys(OsEventTypeList.SCROLL_BOTTOM_EVENT))).toEqual({
      kind: 'gesture',
      gesture: { kind: 'scrollDown' },
    })
    expect(toLensInput(text(OsEventTypeList.DOUBLE_CLICK_EVENT))).toEqual({
      kind: 'gesture',
      gesture: { kind: 'doubleClick' },
    })
    expect(toLensInput(sys(OsEventTypeList.LONG_PRESS_EVENT))).toEqual({
      kind: 'gesture',
      gesture: { kind: 'longPress' },
    })
  })

  it.each(['text_event', 'sys_event'])('§118 accepts only an unambiguous release on %s', (kind) => {
    const parse = (fields: Record<string, unknown>) => evenHubEventFromJson([kind, fields])
    const release = parse({ eventType: 10 })
    expect(ringRelease(release)).toBe(true)
    expect(toLensInput(release)).toBeNull()
    expect(ringRelease(parse({ eventType: 10, Event_Type: 0 }))).toBe(false)
    expect(ringRelease(parse({ eventType: 10, Event_Type: 9 }))).toBe(false)
    expect(ringRelease(parse({ eventType: 9 }))).toBe(false)
    expect(ringRelease(parse({}))).toBe(false)
    expect(ringRelease({ ...release, audioEvent: new AudioEvent({ audioPcm: new Uint8Array(4) }) })).toBe(false)
    expect(ringRelease({ ...release, listEvent: new List_ItemEvent({ eventType: 10 }) })).toBe(false)
    expect(ringRelease({ ...release, menuItemClickEvent: new MenuItemClickEvent({ itemID: 1 }) })).toBe(false)
    expect(ringRelease({ ...text(10), ...sys(10) })).toBe(false)
    expect(
      ringRelease({ sysEvent: new Sys_ItemEvent({ eventType: 10, imuData: { x: 1, y: 2, z: 3 } as never }) }),
    ).toBe(false)
  })
  it('ignores long-press release, IMU and audio frames', () => {
    expect(toLensInput(sys(OsEventTypeList.LONG_PRESS_RELEASE_EVENT))).toBeNull()
    expect(toLensInput(sys(OsEventTypeList.IMU_DATA_REPORT))).toBeNull()
    expect(toLensInput({ sysEvent: new Sys_ItemEvent({ imuData: { x: 1, y: 2, z: 3 } as never }) })).toBeNull()
    expect(toLensInput({ audioEvent: new AudioEvent({ audioPcm: new Uint8Array(4) }) })).toBeNull()
    expect(toLensInput({})).toBeNull()
  })

  it('unknown event types are ignored, never treated as a click', () => {
    expect(toLensInput({ textEvent: { eventType: 'WHATEVER' } as never })).toBeNull()
    expect(toLensInput({ textEvent: { eventType: 42 } as never })).toBeNull()
  })

  it.each(['text_event', 'sys_event', 'list_event'])(
    'distinguishes a default tap from an unknown type on %s',
    (kind) => {
      const parse = (fields: Record<string, unknown>) => toLensInput(evenHubEventFromJson([kind, fields]))
      for (const value of [null, undefined, 0, '0', 'click', 'CLICK_EVENT']) {
        expect(parse({ Event_Type: value })).toEqual({ kind: 'gesture', gesture: { kind: 'click' } })
      }
      for (const value of [-1, 11, '1', 'unknown', false, {}]) {
        expect(parse({ eventType: value })).toBeNull()
        expect(parse({ eventType: 0, Event_Type: value })).toBeNull()
      }
    },
  )

  it('string event types from the host are accepted', () => {
    expect(toLensInput({ textEvent: { eventType: 'DOUBLE_CLICK_EVENT' } as never })).toEqual({
      kind: 'gesture',
      gesture: { kind: 'doubleClick' },
    })
  })

  it('system events 4–7 pass through as lifecycle', () => {
    expect(toLensInput(sys(4))).toEqual({ kind: 'lifecycle', event: 'foregroundEnter' })
    expect(toLensInput(sys(5))).toEqual({ kind: 'lifecycle', event: 'foregroundExit' })
    expect(toLensInput(sys(6))).toEqual({ kind: 'lifecycle', event: 'abnormalExit' })
    expect(toLensInput(sys(7))).toEqual({ kind: 'lifecycle', event: 'systemExit' })
    expect(toLensInput(text(4))).toEqual({ kind: 'lifecycle', event: 'foregroundEnter' })
  })

  it('list click carries the selected item index and name', () => {
    expect(
      toLensInput({ listEvent: new List_ItemEvent({ currentSelectItemIndex: 2, currentSelectItemName: '要約' }) }),
    ).toEqual({ kind: 'gesture', gesture: { kind: 'click', listIndex: 2, listName: '要約' } })
    expect(toLensInput({ listEvent: new List_ItemEvent({}) })).toEqual({ kind: 'gesture', gesture: { kind: 'click' } })
    expect(
      toLensInput({
        listEvent: new List_ItemEvent({ eventType: OsEventTypeList.DOUBLE_CLICK_EVENT, currentSelectItemIndex: 1 }),
      }),
    ).toEqual({ kind: 'gesture', gesture: { kind: 'doubleClick' } })
  })

  it('drops explicit invalid indices even without raw data or with a matching name', () => {
    for (const index of [-1, 0.5, NaN, Infinity, null, false, '0']) {
      const listEvent = { currentSelectItemIndex: index, currentSelectItemName: '要約' }
      expect(toLensInput({ listEvent } as EvenHubEvent)).toBeNull()
    }
    expect(toLensInput({ listEvent: new List_ItemEvent({ currentSelectItemIndex: -1 }) })).toBeNull()
    expect(toLensInput({ listEvent: { currentSelectItemName: false } } as unknown as EvenHubEvent)).toBeNull()
  })

  it('checks values before SDK coercion for both spellings of native list fields', () => {
    const parse = (fields: Record<string, unknown>) => toLensInput(evenHubEventFromJson(['list_event', fields]))
    for (const value of [-1, '-1', 1.2, null, false, true, '', ' ', ' 2 ', '0x0', '1e0', 'x', {}, [], [1]]) {
      expect(parse({ currentSelectItemIndex: value })).toBeNull()
      expect(parse({ Event_Type: 0, CurrentSelect_ItemIndex: value, CurrentSelect_ItemName: '要約' })).toBeNull()
    }
    expect(parse({ currentSelectItemIndex: 0, CurrentSelect_ItemIndex: 1 })).toBeNull()
    expect(parse({ CURRENT_SELECT_ITEM_INDEX: false })).toBeNull()
    expect(parse({ containerID: 'garbled' })).toBeNull()
    expect(parse({ Container_Name: ['g2lc-menu'] })).toBeNull()
    expect(parse({ Container_ID: '8', containerID: 15 })).toBeNull()
    expect(parse({ CurrentSelect_ItemName: null })).toBeNull()
    expect(parse({ currentSelectItemName: ['要約'] })).toBeNull()
    expect(parse({ eventType: null, currentSelectItemIndex: null })).toBeNull()
    expect(parse({ eventType: null, currentSelectItemIndex: 2 })).toEqual({
      kind: 'gesture',
      gesture: { kind: 'click', listIndex: 2 },
    })
    expect(parse({ currentSelectItemIndex: 0 })).toEqual({ kind: 'gesture', gesture: { kind: 'click', listIndex: 0 } })
    expect(parse({ CurrentSelect_ItemIndex: '02', Event_Type: 'CLICK_EVENT' })).toEqual({
      kind: 'gesture',
      gesture: { kind: 'click', listIndex: 2 },
    })
    expect(parse({ CurrentSelect_ItemName: '要約' })).toEqual({
      kind: 'gesture',
      gesture: { kind: 'click', listName: '要約' },
    })
    expect(parse({})).toEqual({ kind: 'gesture', gesture: { kind: 'click' } })
    expect(parse({ Event_Type: undefined, currentSelectItemIndex: undefined })).toEqual(parse({}))
    expect(parse({ eventType: '0', currentSelectItemIndex: '0' })).toEqual(parse({ currentSelectItemIndex: 0 }))
  })

  it('scroll, close and lifecycle events work even if the firmware reports no selected item', () => {
    for (const eventType of [1, 2, 3, 4, 5, 6, 7, 9]) {
      const event = evenHubEventFromJson({ type: 'listEvent', jsonData: { eventType, currentSelectItemIndex: -1 } })
      expect(toLensInput(event)).toEqual(toLensInput(text(eventType)))
    }
  })

  it('OS contextual menu clicks pass through with a valid id only', () => {
    expect(toLensInput({ menuItemClickEvent: new MenuItemClickEvent({ itemID: 3 }) })).toEqual({
      kind: 'osMenu',
      itemId: 3,
    })
    expect(toLensInput({ menuItemClickEvent: new MenuItemClickEvent({}) })).toBeNull()
  })
})
