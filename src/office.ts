import { BlobReader, type FileEntry, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js/index-native.js'
import sax, { type QualifiedAttribute, type QualifiedTag } from 'sax'
import { fileLimit } from './file-text'

export const types = 'http://schemas.openxmlformats.org/package/2006/content-types'
export function invalid(): never {
  throw new Error()
}
export function parseOffice(
  namespaces: Set<string>,
  xml: string,
  root: string,
  open: (name: string, t: QualifiedTag, parent: string, grandparent: string) => void,
  close?: (name: string) => void,
  text?: (s: string, tag: string, parent: string, grandparent: string) => void,
) {
  const options = { xmlns: true, strictEntities: true }
  const p = sax.parser(true, options)
  const stack: string[] = []
  let count = 0
  p.onerror = p.ondoctype = p.onsgmldeclaration = invalid
  const attrs = new Set<string>()
  p.onopentagstart = () => attrs.clear()
  p.onattribute = (a) => {
    const { uri, local } = a as QualifiedAttribute
    const key = JSON.stringify([uri, local])
    if (attrs.has(key) || attrs.size >= 256) invalid()
    attrs.add(key)
  }
  p.onopentag = (t) => {
    if (!('uri' in t) || stack.length >= 128 || ++count > 250000) invalid()
    const name = (root === 'Types' ? t.uri === types : namespaces.has(t.uri)) ? t.local : ''
    if (!stack.length && (count !== 1 || name !== root)) invalid()
    open(name, t, stack.at(-1) ?? '', stack.at(-2) ?? '')
    stack.push(name)
  }
  p.onclosetag = () => {
    const name = stack.pop()
    close?.(name ?? '')
  }
  p.ontext = p.oncdata = (s) => {
    text?.(s, stack.at(-1) ?? '', stack.at(-2) ?? '', stack.at(-3) ?? '')
  }
  for (let i = 0; i < xml.length; i += 8192) p.write(xml.slice(i, i + 8192))
  p.close()
  if (!count || stack.length) invalid()
}

export async function withOffice<T>(
  blob: Blob,
  process: (files: ReadonlyMap<string, FileEntry>, read: (path: string, max: number) => Promise<string>) => Promise<T>,
) {
  if (!blob.size || blob.size > 16 * fileLimit) invalid()
  const zip = new ZipReader(new BlobReader(blob), {
    useWebWorkers: false,
    checkSignature: true,
    checkOverlappingEntry: true,
  })
  try {
    const files = new Map<string, FileEntry>()
    let count = 0
    for await (const item of zip.getEntriesGenerator()) {
      if (++count > 2048 || item.encrypted || /vbaProject\.bin$/i.test(item.filename)) invalid()
      if (item.directory) continue
      const key = item.filename.toLowerCase()
      if (files.has(key)) invalid()
      files.set(key, item)
    }
    let left = 32 * fileLimit
    async function read(path: string, max: number) {
      const f = files.get(path)
      if (!f?.uncompressedSize || f.uncompressedSize > max) invalid()
      left -= f.uncompressedSize
      if (left < 0) invalid()
      const bytes = await f.getData(new Uint8ArrayWriter())
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    }
    return await process(files, read)
  } finally {
    await zip.close()
  }
}

export const rel = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
])
export const pkg = new Set(['http://schemas.openxmlformats.org/package/2006/relationships'])
export function attr(t: QualifiedTag, key: string, fallback = '') {
  const a = t.attributes[key]
  return a && a.uri === '' ? a.value : fallback
}
export function partPath(target: string, source: string) {
  if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/\/)|[\\?#\p{Cc} ]|%(?:2f|5c|2e|(?![0-9a-f]{2}))/iu.test(target)) invalid()
  // URL clamps traversal above the root. Reject that case before resolving.
  let depth = target.startsWith('/') ? 0 : source.split('/').length - 1
  for (const segment of target.split('/')) {
    if (segment === '..') {
      if (--depth < 0) invalid()
    } else if (segment && segment !== '.') depth++
  }
  const url = new URL(target, 'opc:/' + source)
  if (url.protocol !== 'opc:' || url.host || url.pathname.endsWith('/')) invalid()
  return url.pathname.slice(1).toLowerCase()
}
export function checkRoot(xml: string, expected: string) {
  let found = false
  parseOffice(pkg, xml, 'Relationships', (n, t, parent) => {
    if (n !== 'Relationship' || !attr(t, 'Type').endsWith('/officeDocument')) return
    if (
      found ||
      parent !== 'Relationships' ||
      !rel.has(attr(t, 'Type').slice(0, -'/officeDocument'.length)) ||
      attr(t, 'TargetMode', 'Internal') !== 'Internal' ||
      partPath(attr(t, 'Target'), '') !== expected
    )
      invalid()
    found = true
  })
  if (!found) invalid()
}
export function officeTypes(xml: string) {
  const declared = new Map<string, string>()
  parseOffice(new Set(), xml, 'Types', (name, t, parent) => {
    const kind = attr(t, 'ContentType'),
      path = attr(t, 'PartName').toLowerCase()
    if (/macroenabled|vbaproject/i.test(kind)) invalid()
    if (name === 'Override') {
      if (parent !== 'Types' || !path || declared.has(path)) invalid()
      declared.set(path, kind)
    }
  })
  return declared
}
