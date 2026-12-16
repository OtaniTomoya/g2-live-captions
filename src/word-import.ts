import { BlobReader, type FileEntry, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js/index-native.js'
import sax, { type QualifiedTag } from 'sax'
import { fileLimit, textProblem } from './file-text'

const types = 'http://schemas.openxmlformats.org/package/2006/content-types'
const word = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
])
function invalid(): never {
  throw new Error()
}
function attr(t: QualifiedTag, key: string) {
  return (
    Object.values(t.attributes).find((a) => a.local === key && a.uri === (t.uri === types ? '' : t.uri))?.value ?? ''
  )
}

function parse(
  xml: string,
  root: string,
  open: (name: string, t: QualifiedTag, parent: string) => void,
  close?: (name: string) => void,
  text?: (s: string) => void,
) {
  const options = { xmlns: true, strictEntities: true }
  const p = sax.parser(true, options)
  const stack: string[] = []
  let count = 0
  p.onerror = p.ondoctype = p.onsgmldeclaration = invalid
  p.onopentag = (t) => {
    if (!('uri' in t) || stack.length >= 128 || ++count > 250000) invalid()
    const name = (root === 'Types' ? t.uri === types : word.has(t.uri)) ? t.local : ''
    if (!stack.length && (count !== 1 || name !== root)) invalid()
    open(name, t, stack.at(-1) ?? '')
    stack.push(name)
  }
  p.onclosetag = () => {
    const name = stack.pop()
    close?.(name ?? '')
  }
  p.ontext = p.oncdata = (s) => {
    if (stack.at(-1) === 't') text?.(s)
  }
  for (let i = 0; i < xml.length; i += 8192) p.write(xml.slice(i, i + 8192))
  p.close()
  if (!count || stack.length) invalid()
}

const hides = (t: QualifiedTag) => !['false', '0', 'off'].includes(attr(t, 'val'))
function visibility(xml?: string) {
  const styles = new Map<string, { base: string; hidden: boolean }>()
  const defaults = new Map<string, string>()
  let style: { base: string; hidden: boolean } | undefined
  if (xml !== undefined)
    parse(
      xml,
      'styles',
      (n, t, parent) => {
        if (n === 'style') {
          const id = attr(t, 'styleId')
          if (!id || styles.has(id)) invalid()
          style = { base: '', hidden: false }
          styles.set(id, style)
          if (['true', '1', 'on'].includes(attr(t, 'default'))) defaults.set(attr(t, 'type'), id)
        }
        if (n === 'basedOn' && style && parent === 'style') style.base = attr(t, 'val')
        if (n === 'vanish' && hides(t)) {
          if (!style) invalid()
          style.hidden = true
        }
      },
      (n) => {
        if (n === 'style') style = undefined
      },
    )
  return (id: string, type: string) => {
    let key = id || defaults.get(type)
    for (let i = 0; key; i++) {
      if (i >= 64) invalid()
      const value = styles.get(key)
      if (value?.hidden) return true
      key = value?.base
    }
    return false
  }
}

function bodyText(xml: string, hidden: ReturnType<typeof visibility>) {
  const chunks: string[] = []
  let length = 0
  let skip = 0,
    body = false,
    seen = false,
    paragraph = false,
    run = false,
    reading = false
  let paragraphStyle = '',
    runStyle = '',
    vanish = false
  function add(s: string) {
    length += s.length
    if (length > fileLimit + 1) invalid()
    chunks.push(s)
  }
  parse(
    xml,
    'document',
    (n, t, parent) => {
      if (skip) {
        skip++
        return
      }
      if (n === 'body' && parent === 'document') {
        if (seen) invalid()
        body = seen = true
      }
      if (!body) return
      if (
        !n ||
        [
          'del',
          'moveFrom',
          'drawing',
          'pict',
          'object',
          'txbxContent',
          'rPrChange',
          'pPrChange',
          'sdtPr',
          'rubyPr',
          'rt',
        ].includes(n)
      ) {
        skip = 1
        return
      }
      if (n === 'p') {
        if (paragraph) invalid()
        paragraph = true
        paragraphStyle = ''
      }
      if (n === 'pStyle' && parent === 'pPr') paragraphStyle = attr(t, 'val')
      if (n === 'r' && paragraph) {
        if (run) invalid()
        run = true
        runStyle = ''
        vanish = false
      }
      if (!run) return
      if (n === 'rStyle' && parent === 'rPr') runStyle = attr(t, 'val')
      if (n === 'vanish' && parent === 'rPr' && hides(t)) vanish = true
      if (parent !== 'r' || vanish || hidden(paragraphStyle, 'paragraph') || hidden(runStyle, 'character')) return
      if (n === 't') reading = true
      if (n === 'br' || n === 'cr') add('\n')
      if (n === 'tab') add('\t')
      if (n === 'noBreakHyphen') add('‑')
    },
    (n) => {
      if (skip) {
        skip--
        return
      }
      if (!body) return
      if (n === 'body') body = false
      if (n === 't') reading = false
      if (n === 'r') run = false
      if (n === 'p') {
        paragraph = false
        add('\n')
      }
      if (n === 'tc' || n === 'tr') {
        const last = chunks.at(-1)
        if (last === (n === 'tc' ? '\n' : '\t')) {
          chunks.pop()
          length--
        }
        add(n === 'tc' ? '\t' : '\n')
      }
    },
    (s) => {
      if (reading) add(s)
    },
  )
  const result = chunks.join('').replace(/\n$/, '')
  if (!seen || textProblem(result)) invalid()
  return result
}

export async function wordText(blob: Blob) {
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
    async function read(path: string, max: number) {
      const f = files.get(path)
      if (!f?.uncompressedSize || f.uncompressedSize > max) invalid()
      const bytes = await f.getData(new Uint8ArrayWriter())
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    }
    let found = false
    parse(await read('[content_types].xml', fileLimit / 2), 'Types', (name, t, parent) => {
      const kind = attr(t, 'ContentType')
      if (/macroenabled|vbaproject/i.test(kind)) invalid()
      if (name === 'Override' && parent === 'Types' && attr(t, 'PartName').toLowerCase() === '/word/document.xml') {
        if (found || kind !== 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml')
          invalid()
        found = true
      }
    })
    if (!found) invalid()
    const hidden = visibility(files.has('word/styles.xml') ? await read('word/styles.xml', 2 * fileLimit) : undefined)
    return bodyText(await read('word/document.xml', 8 * fileLimit), hidden)
  } finally {
    await zip.close()
  }
}
