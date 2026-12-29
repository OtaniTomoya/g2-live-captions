import {
  CreateStartUpPageContainer,
  ImageContainerProperty,
  ListContainerProperty,
  ListItemContainerProperty,
  RebuildPageContainer,
  TextContainerProperty,
} from '@evenrealities/even_hub_sdk'
import type { Width } from '../config'

/**
 * Container geometry for every lens screen (SPEC §5.1, §5.2). Pure; no bridge calls.
 *
 * Every page is a list of boxes. A page's `key` captures everything that needs
 * `rebuildPageContainer` to change (geometry, roles, list items); content changes go through
 * `textContainerUpgrade` / `updateImageRawData` instead.
 */

export const SCREEN = { width: 576, height: 288, lineHeight: 27 } as const

/** Platform limits (SPEC §2, SDK 0.0.16 README, simulator 0.7.3 list limits). */
export const LIMITS = {
  text: 8,
  image: 4,
  total: 12,
  createChars: 1000,
  upgradeChars: 2000,
  imageMinW: 20,
  imageMaxW: 288,
  imageMinH: 20,
  imageMaxH: 144,
  listItems: 20,
  listItemBytes: 63,
} as const

/** paddingLength of every text container; text inner width = width − 2·TEXT_PAD. */
export const TEXT_PAD = 4
/** Cue icon slot in front of the cue text (icon 24 px + gap). */
export const ICON_SLOT = 28
export const ICON_SIZE = 24
export const APERTURE_SIZE = 28
/** Aperture in the top-right corner (SPEC §5.2). Cue text never reaches into its column. */
export const APERTURE_X = SCREEN.width - APERTURE_SIZE
const APERTURE_GAP = 4

/** Columns per width setting, centred (SPEC §5.2). */
export const COLUMN: Readonly<Record<Width, { readonly x: number; readonly w: number }>> = {
  narrow: { x: 120, w: 336 },
  medium: { x: 60, w: 456 },
  wide: { x: 0, w: 576 },
}
export const WIDTHS: readonly Width[] = ['narrow', 'medium', 'wide']

/** Text brightness 0–4 (SDK `textColor`, answers SPEC Q6). */
export const BRIGHTNESS = {
  cue: 4,
  trigger: 2,
  status: 3,
  strip: 2,
  captions: 4,
  main: 4,
  footer: 2,
  trHistory: 3,
  trSource: 2,
  trText: 4,
  trPartial: 2,
  dow0: 4,
  dow1: 4,
  dow2: 4,
  dow3: 4,
  dow4: 4,
  dow5: 4,
  dow6: 4,
} as const

export type TextRole =
  | 'cue'
  | 'trigger'
  | 'status'
  | 'strip'
  | 'captions'
  | 'main'
  | 'footer'
  | 'trHistory'
  | 'trSource'
  | 'trText'
  | 'trPartial'
  | (typeof calendarColumns)[number]
export const PORTRAIT_W = 80,
  PORTRAIT_H = 100,
  PORTRAIT_SLOT = PORTRAIT_W + 4
export type ImageRole = 'aperture' | 'icon' | 'portrait' | 'weather'
export type ListRole = 'menu' | 'lensMenu'
export type Role = TextRole | ImageRole | ListRole

/** Stable id per role, the same on every page, so a role always maps to one container. */
export const CONTAINER_ID: Readonly<Record<Role, number>> = {
  cue: 1,
  trigger: 2,
  status: 3,
  strip: 4,
  captions: 5,
  main: 6,
  footer: 7,
  menu: 8,
  aperture: 9,
  icon: 10,
  trHistory: 11,
  trSource: 12,
  trText: 13,
  trPartial: 14,
  dow0: 18,
  dow1: 19,
  dow2: 20,
  dow3: 21,
  dow4: 22,
  dow5: 23,
  dow6: 24,
  lensMenu: 15,
  portrait: 16,
  weather: 17,
}

interface BoxBase {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly z: number
}
export interface TextBox extends BoxBase {
  readonly kind: 'text'
  readonly role: TextRole
  readonly lines: number
  readonly capture: boolean
  readonly border?: boolean
  readonly brightness: number
}
export interface ImageBox extends BoxBase {
  readonly kind: 'image'
  readonly role: ImageRole
}
export interface ListBox extends BoxBase {
  readonly kind: 'list'
  readonly role: ListRole
  readonly items: readonly string[]
  readonly capture: true
}
export type Box = TextBox | ImageBox | ListBox

export type ScreenKind =
  | 'start'
  | 'hint'
  | 'session'
  | 'captions'
  | 'menu'
  | 'history'
  | 'reader'
  | 'recorder'
  | 'prepNote'
  | 'minutes'
  | 'paused'
  | 'endConfirm'
  | 'translate'
  | 'translateStart'

export interface PageLayout {
  readonly screen: ScreenKind
  readonly key: string
  readonly boxes: readonly Box[]
}

export function textHeight(lines: number): number {
  return lines * SCREEN.lineHeight + 2 * TEXT_PAD
}
export function innerWidth(box: { readonly w: number }): number {
  return box.w - 2 * TEXT_PAD
}

/** Cue column: the width's column clipped so it never reaches the aperture column. */
export function cueColumn(width: Width): { readonly x: number; readonly right: number } {
  const c = COLUMN[width]
  return { x: c.x, right: Math.min(c.x + c.w, APERTURE_X - APERTURE_GAP) }
}
/** Inner text width of the cue body at a cue width (column minus icon slot and padding). */
export function cueInnerWidth(width: Width, portrait = false): number {
  const c = cueColumn(width)
  return c.right - (c.x + ICON_SLOT) - 2 * TEXT_PAD - (portrait ? PORTRAIT_SLOT : 0)
}
/** Inner text width of the transcript strip / captions-only text at a caption width. */
export function captionInnerWidth(width: Width): number {
  return COLUMN[width].w - 2 * TEXT_PAD
}
/** Inner width of the session status line (column of the cue width setting). */
export function statusInnerWidth(width: Width): number {
  return COLUMN[width].w - 2 * TEXT_PAD
}

/** Cue area: 4 lines = up to 3 body lines + the trigger line (SPEC §5.2). */
export const CUE_BODY_LINES = 3
export const STRIP_LINES = 3
export const CAPTION_LINES = 9
export const SESSION_STATUS_Y = 135
export const STRIP_Y = 180
/** Bottom status line on every non-session screen. */
export const BOTTOM_STATUS_Y = 252
export const PAGE_LINES = 7

type BoxSpec = Omit<TextBox, 'z'> | Omit<ImageBox, 'z'> | Omit<ListBox, 'z'>

function page(screen: ScreenKind, specs: readonly BoxSpec[]): PageLayout {
  // zOrderIndex: set on every container (all-or-none), unique; images last = in front.
  const ordered = [...specs.filter((s) => s.kind !== 'image'), ...specs.filter((s) => s.kind === 'image')]
  const boxes = ordered.map((s, i) => ({ ...s, z: i + 1 }) as Box)
  return { screen, key: JSON.stringify([screen, boxes]), boxes }
}

function text(role: TextRole, x: number, y: number, w: number, lines: number, capture = false): Omit<TextBox, 'z'> {
  return { kind: 'text', role, x, y, w, h: textHeight(lines), lines, capture, brightness: BRIGHTNESS[role] }
}

function bottomStatus(w: number = SCREEN.width): Omit<TextBox, 'z'> {
  return text('status', 0, BOTTOM_STATUS_Y, w, 1)
}

export interface SessionLayoutOptions {
  readonly portraitId?: string
  /** Width chosen for the cue on the lens (or the last one, so dismissing never rebuilds). */
  readonly cueWidth: Width
  /** Body lines of that cue's first page (1–3); the trigger line sits right below. */
  readonly bodyLines: number
  /** Settings cue width; the status line uses its column for the whole session. */
  readonly statusWidth: Width
  readonly strip: boolean
  readonly captionWidth: Width
}

export function sessionLayout(o: SessionLayoutOptions): PageLayout {
  const body = Math.min(CUE_BODY_LINES, Math.max(1, Math.trunc(o.bodyLines)))
  const col = cueColumn(o.cueWidth)
  const left = col.x + (o.portraitId ? PORTRAIT_SLOT : 0)
  const tx = left + ICON_SLOT
  const tw = col.right - tx
  const status = COLUMN[o.statusWidth]
  const strip = COLUMN[o.captionWidth]
  const iconY = TEXT_PAD + Math.floor((SCREEN.lineHeight - ICON_SIZE) / 2)
  const specs: BoxSpec[] = [
    text('cue', tx, 0, tw, body, true),
    text('trigger', tx, textHeight(body), tw, 1),
    text('status', status.x, SESSION_STATUS_Y, status.w, 1),
  ]
  if (o.strip) specs.push(text('strip', strip.x, STRIP_Y, strip.w, STRIP_LINES))
  if (o.portraitId) specs.push({ kind: 'image', role: 'portrait', x: col.x, y: 0, w: PORTRAIT_W, h: PORTRAIT_H })
  specs.push({ kind: 'image', role: 'icon', x: left + 2, y: iconY, w: ICON_SIZE, h: ICON_SIZE })
  if (!o.portraitId)
    specs.push({ kind: 'image', role: 'aperture', x: APERTURE_X, y: 0, w: APERTURE_SIZE, h: APERTURE_SIZE })
  const result = page('session', specs)
  return o.portraitId ? { ...result, key: result.key + ':' + o.portraitId } : result
}

/** Captions-only: up to 9 lines from the top, status + aperture on the bottom line. */
export function captionsLayout(captionWidth: Width): PageLayout {
  const c = COLUMN[captionWidth]
  return page('captions', [
    text('captions', c.x, 0, c.w, CAPTION_LINES, true),
    bottomStatus(APERTURE_X - APERTURE_GAP),
    {
      kind: 'image',
      role: 'aperture',
      x: APERTURE_X,
      y: SCREEN.height - APERTURE_SIZE - 2,
      w: APERTURE_SIZE,
      h: APERTURE_SIZE,
    },
  ])
}

export const recorderLayout = page('recorder', [text('main', 0, BOTTOM_STATUS_Y, SCREEN.width, 1, true)])

export function hubLayout(style: 'plain' | 'text' | 'cards', weather = false): PageLayout {
  const cards = style === 'cards'
  if (style === 'plain') return page('start', [text('main', 0, 36, 576, 6, true), bottomStatus()])
  return page('start', [
    ...(weather ? [{ kind: 'image' as const, role: 'weather' as const, x: 0, y: 4, w: 24, h: 24 }] : []),
    { ...text('footer', weather ? 28 : 0, 0, weather ? 364 : 300, 1), border: cards },
    { ...text('trigger', weather ? 396 : 304, 0, weather ? 144 : 236, 1), border: cards },
    { ...text('main', 0, 44, 576, 7, true), border: cards },
    bottomStatus(),
    { kind: 'image', role: 'aperture', x: APERTURE_X, y: 0, w: APERTURE_SIZE, h: APERTURE_SIZE },
  ])
}
export const calendarColumns = ['dow0', 'dow1', 'dow2', 'dow3', 'dow4', 'dow5', 'dow6'] as const
export function gridLayout(period: string): PageLayout {
  const layout = page('start', [
    ...calendarColumns.map((role, i) => text(role, 1 + i * 82, 0, 82, 7)),
    text('main', 0, 199, 576, 3, true),
  ])
  return { ...layout, key: layout.key + period }
}
export function taskColumnsLayout() {
  return page('start', [
    text('trigger', 0, 0, 214, 7),
    text('main', 220, 0, 356, 7, true),
    text('footer', 0, 207, 576, 1),
    bottomStatus(),
  ])
}
export function hubTaskLayout(): PageLayout {
  return page('start', [text('main', 0, 0, 576, 7, true), text('footer', 0, 207, 576, 1), bottomStatus()])
}
export function startLayout(): PageLayout {
  return page('start', [text('main', 0, 81, SCREEN.width, 3, true), bottomStatus()])
}

export function hintLayout(): PageLayout {
  return page('hint', [text('main', 0, 0, SCREEN.width, 6, true), bottomStatus()])
}

export function pausedLayout(): PageLayout {
  return page('paused', [
    text('main', 0, 81, SCREEN.width, 2, true),
    bottomStatus(),
    { kind: 'image', role: 'aperture', x: APERTURE_X, y: 0, w: APERTURE_SIZE, h: APERTURE_SIZE },
  ])
}

export function endConfirmLayout(): PageLayout {
  return page('endConfirm', [text('main', 0, 81, SCREEN.width, 3, true), bottomStatus()])
}

/** History, prep note and minutes: a paged text view + a dim footer line. */
export function pagedLayout(screen: 'reader' | 'history' | 'prepNote' | 'minutes'): PageLayout {
  return page(screen, [
    text('main', 0, 0, SCREEN.width, PAGE_LINES, true),
    text('footer', 0, textHeight(PAGE_LINES), SCREEN.width, 1),
    bottomStatus(),
  ])
}

/** Actions menu / lens menu: native list widget (SPEC §5.1), one item per scroll step. */
export function menuLayout(items: readonly string[], role: ListRole = 'menu'): PageLayout {
  return page('menu', [
    {
      kind: 'list',
      role,
      x: 0,
      y: 0,
      w: SCREEN.width,
      h: BOTTOM_STATUS_Y - 4,
      items: items.slice(0, LIMITS.listItems).map(clampListItem),
      capture: true,
    },
    bottomStatus(),
  ])
}

/** Translation mode lines (SPEC §16.2). */
export const TR_LINES = { history: 2, source: 1, text: 4, partial: 1 } as const

/** Translation mode (SPEC §16.2): fixed geometry, so a run never rebuilds the page. */
export function translateLayout(): PageLayout {
  const w = SCREEN.width
  const y1 = textHeight(TR_LINES.history)
  const y2 = y1 + textHeight(TR_LINES.source)
  const y3 = y2 + textHeight(TR_LINES.text)
  return page('translate', [
    text('trHistory', 0, 0, w, TR_LINES.history, true),
    text('trSource', 0, y1, w, TR_LINES.source),
    text('trText', 0, y2, w, TR_LINES.text),
    text('trPartial', 0, y3, w, TR_LINES.partial),
    bottomStatus(),
  ])
}

export function translateStartLayout(): PageLayout {
  return page('translateStart', [text('main', 0, 81, SCREEN.width, 4, true), bottomStatus()])
}

export function textBox(layout: PageLayout, role: TextRole): TextBox | undefined {
  return layout.boxes.find((x): x is TextBox => x.kind === 'text' && x.role === role)
}
/** Inner width of the box with that role on a page, or 0 when the page has none. */
export function roleInnerWidth(layout: PageLayout, role: TextRole): number {
  const b = textBox(layout, role)
  return b ? innerWidth(b) : 0
}

export type TextContents = Readonly<Partial<Record<TextRole, string>>>

/** Keeps whole lines from the head or the tail so `content` has at most `max` chars. */
export function clampContent(content: string, max: number, keep: 'head' | 'tail'): string {
  if (content.length <= max) return content
  const lines = content.split('\n')
  while (lines.length > 1 && lines.join('\n').length > max) {
    if (keep === 'tail') lines.shift()
    else lines.pop()
  }
  const one = lines.join('\n')
  if (one.length <= max) return one
  // A single line longer than max: cut by UTF-16 length without splitting a surrogate pair.
  let out = ''
  const cps = Array.from(one)
  if (keep === 'head') {
    for (const c of cps) {
      if (out.length + c.length > max) break
      out += c
    }
  } else {
    for (let i = cps.length - 1; i >= 0; i--) {
      const c = cps[i] as string
      if (out.length + c.length > max) break
      out = c + out
    }
  }
  return out
}

export const KEEP: Readonly<Record<TextRole, 'head' | 'tail'>> = {
  cue: 'head',
  trigger: 'head',
  status: 'head',
  strip: 'tail',
  captions: 'tail',
  main: 'head',
  footer: 'head',
  trHistory: 'tail',
  trSource: 'head',
  trText: 'tail',
  trPartial: 'tail',
  dow0: 'head',
  dow1: 'head',
  dow2: 'head',
  dow3: 'head',
  dow4: 'head',
  dow5: 'head',
  dow6: 'head',
}

/**
 * Contents for a create/rebuild payload: the whole payload stays ≤ 1000 chars (the SDK does not
 * say whether the limit is per container or per page, so the stricter reading is used). Over
 * budget, every container is cut to an even share (whole lines; captions keep their tail); the
 * renderer then sends the full text through textContainerUpgrade (≤ 2000 per container).
 */
export function rebuildContents(layout: PageLayout, contents: TextContents): Record<TextRole, string> {
  const roles = layout.boxes.filter((b): b is TextBox => b.kind === 'text').map((b) => b.role)
  const out = {} as Record<TextRole, string>
  for (const r of roles) out[r] = clampContent(contents[r] ?? '', LIMITS.createChars, KEEP[r])
  const total = roles.reduce((n, r) => n + out[r].length, 0)
  if (total <= LIMITS.createChars) return out
  const share = Math.floor(LIMITS.createChars / Math.max(1, roles.length))
  for (const r of roles) out[r] = clampContent(out[r], share, KEEP[r])
  return out
}

export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length
}

/** Cuts a list label to the list widget's per-item byte limit. */
export function clampListItem(s: string): string {
  const cps = Array.from(s)
  while (cps.length > 0 && utf8Bytes(cps.join('')) > LIMITS.listItemBytes) cps.pop()
  return cps.join('')
}

function containerName(role: Role): string {
  return `g2lc-${role}`
}

export function containerRef(role: Role): { readonly containerID: number; readonly containerName: string } {
  return { containerID: CONTAINER_ID[role], containerName: containerName(role) }
}

export interface PagePayload {
  readonly containerTotalNum: number
  readonly textObject: TextContainerProperty[]
  readonly imageObject: ImageContainerProperty[]
  readonly listObject: ListContainerProperty[]
}

/** Builds the SDK container models for a page; text containers carry `contents` (fitted). */
export function pagePayload(layout: PageLayout, contents: TextContents): PagePayload {
  const fitted = rebuildContents(layout, contents)
  const textObject: TextContainerProperty[] = []
  const imageObject: ImageContainerProperty[] = []
  const listObject: ListContainerProperty[] = []
  for (const b of layout.boxes) {
    const common = {
      xPosition: b.x,
      yPosition: b.y,
      width: b.w,
      height: b.h,
      ...containerRef(b.role),
      zOrderIndex: b.z,
    }
    if (b.kind === 'text') {
      textObject.push(
        new TextContainerProperty({
          ...common,
          borderWidth: b.border ? 1 : 0,
          ...(b.border ? { borderColor: 15 } : {}),
          paddingLength: TEXT_PAD,
          isEventCapture: b.capture ? 1 : 0,
          content: fitted[b.role],
          textColor: b.brightness,
        }),
      )
    } else if (b.kind === 'image') {
      imageObject.push(new ImageContainerProperty(common))
    } else {
      listObject.push(
        new ListContainerProperty({
          ...common,
          borderWidth: 0,
          paddingLength: TEXT_PAD,
          isEventCapture: 1,
          itemContainer: new ListItemContainerProperty({
            itemCount: b.items.length,
            itemName: [...b.items],
            isItemSelectBorderEn: 1,
          }),
        }),
      )
    }
  }
  return {
    containerTotalNum: textObject.length + imageObject.length + listObject.length,
    textObject,
    imageObject,
    listObject,
  }
}

export function createPayload(layout: PageLayout, contents: TextContents): CreateStartUpPageContainer {
  return new CreateStartUpPageContainer(pagePayload(layout, contents))
}
export function rebuildPayload(layout: PageLayout, contents: TextContents): RebuildPageContainer {
  return new RebuildPageContainer(pagePayload(layout, contents))
}

export function agentLayout(screen: 'reader' | 'start' = 'reader'): PageLayout {
  const y = textHeight(PAGE_LINES)
  return page(screen, [
    text('main', 0, 0, SCREEN.width, PAGE_LINES, true),
    text('footer', ICON_SLOT, y, SCREEN.width - ICON_SLOT, 1),
    bottomStatus(),
    {
      kind: 'image',
      role: 'icon',
      x: 2,
      y: y + TEXT_PAD + Math.floor((SCREEN.lineHeight - ICON_SIZE) / 2),
      w: ICON_SIZE,
      h: ICON_SIZE,
    },
  ])
}
