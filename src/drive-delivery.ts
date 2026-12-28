import Dexie, { type ObservabilitySet } from 'dexie'
import { z } from 'zod'
import { containsAccess } from './calendar'
import { containsStoredKey, type Settings } from './config'
import { driveUpdate } from './drive-doc'
import { abortable } from './llm/client'
import { DOCS_ORIGIN } from './providers'
import { limitedBody } from './search'

const drive = 'https://www.googleapis.com/drive/v3/files'
const docs = DOCS_ORIGIN + '/v1/documents/'
const mimeType = 'application/vnd.google-apps.document'
const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/)
const revision = z.string().min(1).max(2048)
const version = z.string().regex(/^[1-9][0-9]{0,19}$/)
export const driveReceipt = z.strictObject({
  id,
  revision,
  version: version.optional(),
  fingerprint: z.string().length(44).optional(),
})
type Receipt = z.infer<typeof driveReceipt>
const metadata = z.object({
  id,
  version,
  mimeType: z.literal(mimeType),
  ownedByMe: z.literal(true),
  shared: z.literal(false),
  permissions: z.tuple([z.object({ type: z.literal('user'), role: z.literal('owner') })]),
  trashed: z.literal(false),
  capabilities: z.object({ canEdit: z.literal(true) }),
  appProperties: z.object({ g2Document: z.uuidv4() }),
})
const fields = 'id,version,mimeType,ownedByMe,shared,permissions(type,role),trashed,capabilities(canEdit),appProperties'
const paragraph = z.object({
  startIndex: z.int().positive(),
  endIndex: z.int().positive(),
  paragraph: z.object({ elements: z.array(z.object({ textRun: z.object({ content: z.string() }) })).min(1) }),
})
const absent = z.record(z.string(), z.never()).optional()
const document = z.object({
  documentId: id,
  revisionId: revision,
  tabs: z.tuple([
    z.object({
      tabProperties: z.object({ tabId: z.string().min(1).max(256) }),
      childTabs: z.array(z.never()).optional(),
      documentTab: z.object({
        headers: absent,
        footers: absent,
        footnotes: absent,
        positionedObjects: absent,
        inlineObjects: absent,
        body: z.object({
          content: z.tuple([z.object({ sectionBreak: z.object({}), endIndex: z.literal(1) }), paragraph], paragraph),
        }),
      }),
    }),
  ]),
})
type Delivery = {
  database: string
  marker: string
  action: { kind: 'create' } | { kind: 'recover' } | { kind: 'update'; previous: Receipt }
  outline: Parameters<typeof driveUpdate>[0]
  settings: Settings
  token: string
  signal: AbortSignal
  current: () => Promise<boolean>
  active: () => boolean
}
type Failure = 'cancelled' | 'access' | 'rate' | 'conflict' | 'unknown' | 'unavailable'
type Result = { ok: true; receipt: Receipt; unverified?: true } | { ok: false; reason: Failure; notCreated?: true }
export async function deliverDrive({
  database,
  marker,
  action,
  outline,
  settings,
  token,
  signal,
  current,
  active,
}: Delivery): Promise<Result> {
  const invalidated = new AbortController()
  const sources = ['sessions', 'recaps', 'segments', 'deletion'].map((name) => 'idb://' + database + '/' + name + '/')
  const changed = (parts: ObservabilitySet) => {
    if (Object.keys(parts).some((key) => sources.some((prefix) => key.startsWith(prefix)))) invalidated.abort()
  }
  const deadline = AbortSignal.any([invalidated.signal, signal, AbortSignal.timeout(45000)])
  const stale = () => deadline.aborted || settings.privateMode || !active()
  let failure: Failure = 'unavailable'
  let mayExist = action.kind !== 'create'
  let writing = false
  const reject = () => {
    throw new Error()
  }
  async function call(url: string, body?: unknown, guard?: { file: string; version: string }): Promise<unknown> {
    const json = JSON.stringify(body)
    if ([url, json ?? ''].some((value) => containsAccess(value, token) || containsStoredKey(value, settings))) reject()
    if (stale() || !(await abortable(current(), deadline)) || stale()) {
      failure = 'cancelled'
      reject()
    }
    if (guard) {
      // Perform the final permission check after the last asynchronous local validation.
      const latest = metadata.safeParse(await call(drive + '/' + guard.file + '?fields=' + fields)).data
      if (
        !latest ||
        latest.id !== guard.file ||
        latest.appProperties.g2Document !== marker ||
        latest.version !== guard.version ||
        stale()
      ) {
        failure = 'conflict'
        reject()
      }
    }
    const creating = body && url === drive + '?fields=id'
    if (creating) mayExist = true
    if (body) writing = true
    const res = await abortable(
      fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(json ? { body: json } : {}),
        signal: deadline,
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        credentials: 'omit',
        cache: 'no-store',
      }),
      deadline,
    )
    if (res.status !== 200 || res.redirected || stale()) {
      void res.body?.cancel().catch(() => {})
      if (!stale() && [400, 401, 403, 409, 412, 429].includes(res.status)) {
        if (creating && !res.redirected) mayExist = false
        writing = false
        failure = res.status === 429 ? 'rate' : res.status === 401 || res.status === 403 ? 'access' : 'conflict'
      }
      reject()
    }
    const raw = await abortable(limitedBody(res, deadline).text(), deadline)
    if (stale() || containsAccess(raw, token) || containsStoredKey(raw, settings)) reject()
    return JSON.parse(raw)
  }
  async function snapshot(file: string) {
    const url = docs + file + '?includeTabsContent=true'
    const raw = await call(url)
    const before = document.parse(raw)
    // Include formatting, suggestions and objects as well as text. A changed serialization fails closed.
    const bytes = new TextEncoder().encode(JSON.stringify((raw as { tabs: unknown }).tabs))
    const fingerprint = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))))
    const meta = metadata.parse(await call(drive + '/' + file + '?fields=' + fields))
    const after = z
      .object({ documentId: id, revisionId: revision })
      .parse(await call(docs + file + '?fields=documentId,revisionId'))
    if (
      meta.id !== file ||
      meta.appProperties.g2Document !== marker ||
      before.documentId !== file ||
      after.documentId !== file ||
      before.revisionId !== after.revisionId
    )
      reject()
    const tab = before.tabs[0]
    const parts = tab.documentTab.body.content
    return {
      fingerprint,
      revision: before.revisionId,
      version: meta.version,
      tab: tab.tabProperties.tabId,
      end: parts[parts.length - 1]!.endIndex,
      empty:
        parts.length === 2 &&
        parts[1].startIndex === 1 &&
        parts[1].endIndex === 2 &&
        parts[1].paragraph.elements.length === 1 &&
        parts[1].paragraph.elements[0]?.textRun.content === '\n',
    }
  }
  Dexie.on('storagemutated', changed)
  try {
    if (!z.uuidv4().safeParse(marker).success || !token || !outline.length || stale())
      return { ok: false, reason: 'cancelled', ...(!mayExist ? { notCreated: true } : {}) }
    let file: string
    if (action.kind === 'create') {
      file = z
        .object({ id })
        .parse(
          await call(drive + '?fields=id', { name: '会話の要約', mimeType, appProperties: { g2Document: marker } }),
        ).id
      writing = false
    } else if (action.kind === 'recover') {
      const query = new URLSearchParams({
        q:
          "appProperties has { key='g2Document' and value='" +
          marker +
          "' } and mimeType='" +
          mimeType +
          "' and trashed=false",
        fields: 'nextPageToken,incompleteSearch,files(id)',
        pageSize: '2',
        spaces: 'drive',
        corpora: 'user',
      })
      file = z
        .object({
          nextPageToken: z.never().optional(),
          incompleteSearch: z.literal(false).optional(),
          files: z.tuple([z.object({ id })]),
        })
        .parse(await call(drive + '?' + query)).files[0].id
    } else file = driveReceipt.parse(action.previous).id
    const target = await snapshot(file)
    if (
      action.kind === 'update'
        ? target.revision !== action.previous.revision &&
          (target.version !== action.previous.version || target.fingerprint !== action.previous.fingerprint)
        : !target.empty
    )
      return { ok: false, reason: 'conflict' }
    const result = z
      .object({ documentId: z.literal(file), writeControl: z.object({ requiredRevisionId: revision }) })
      .parse(
        await call(docs + file + ':batchUpdate', driveUpdate(outline, target.revision, target.end, target.tab), {
          file,
          version: target.version,
        }),
      )
    writing = false
    const receipt: Receipt = { id: file, revision: result.writeControl.requiredRevisionId }
    try {
      const verified = await snapshot(file)
      if (verified.revision === receipt.revision) {
        receipt.version = verified.version
        receipt.fingerprint = verified.fingerprint
      }
    } catch {
      // The write was acknowledged. Never substitute a later revision.
    }
    return receipt.version ? { ok: true, receipt } : { ok: true, receipt, unverified: true }
  } catch {
    return {
      ok: false,
      reason: writing ? 'unknown' : stale() ? 'cancelled' : failure,
      ...(!mayExist ? { notCreated: true } : {}),
    }
  } finally {
    Dexie.on.storagemutated.unsubscribe(changed)
  }
}
