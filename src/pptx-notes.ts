import { fileLimit } from './file-text'
import { attr, checkRoot, invalid, officeTypes, parseOffice, partPath, pkg, rel, withOffice } from './office'
import { slideNotes } from './slide-protocol'

const main = 'ppt/presentation.xml'
const mime = 'application/vnd.openxmlformats-officedocument.presentationml.'
const presentation = new Set([
  'http://schemas.openxmlformats.org/presentationml/2006/main',
  'http://purl.oclc.org/ooxml/presentationml/main',
])
const drawing = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main',
])
const namespaces = new Set([...presentation, ...drawing])

function links(xml: string, source: string, kind: string) {
  const ids = new Set<string>()
  const targets = new Map<string, string>()
  parseOffice(pkg, xml, 'Relationships', (name, t, parent) => {
    if (name !== 'Relationship') return
    const id = attr(t, 'Id'),
      type = attr(t, 'Type')
    if (parent !== 'Relationships' || !id || ids.has(id)) invalid()
    ids.add(id)
    if (!type.endsWith('/' + kind)) return
    if (!rel.has(type.slice(0, -kind.length - 1)) || attr(t, 'TargetMode', 'Internal') !== 'Internal') invalid()
    targets.set(id, partPath(attr(t, 'Target'), source))
  })
  return targets
}

function order(xml: string, targets: Map<string, string>) {
  const paths = new Set<string>()
  const ids = new Set<number>()
  let list = false
  parseOffice(presentation, xml, 'presentation', (name, t, parent, grand) => {
    if (name === 'sldIdLst' && parent === 'presentation') {
      if (list) invalid()
      list = true
    }
    if (name !== 'sldId' || parent !== 'sldIdLst' || grand !== 'presentation') return
    const refs = Object.values(t.attributes).filter((a) => rel.has(a.uri) && a.local === 'id')
    const raw = attr(t, 'id').trim()
    if (!/^\+?[0-9]+$/.test(raw)) invalid()
    const id = Number(raw)
    const path = targets.get(refs[0]?.value ?? '')
    if (
      !Number.isInteger(id) ||
      id < 256 ||
      id >= 2147483648 ||
      ids.has(id) ||
      refs.length !== 1 ||
      !path ||
      paths.has(path)
    )
      invalid()
    paths.add(path)
    ids.add(id)
  })
  if (!paths.size || paths.size !== targets.size) invalid()
  return paths
}

function body(xml: string) {
  const stack: string[] = []
  let hidden = false,
    inside = false,
    found = false,
    text = '',
    paragraphs = 0
  const shape = 'p:notes/p:cSld/p:spTree/p:sp'
  const para = shape + '/p:txBody/a:p'
  parseOffice(
    namespaces,
    xml,
    'notes',
    (_, t) => {
      if (t.uri === 'http://schemas.openxmlformats.org/markup-compatibility/2006' && t.local === 'AlternateContent')
        invalid()
      const tag =
        t.local.length > 12 ? '?' : presentation.has(t.uri) ? 'p:' + t.local : drawing.has(t.uri) ? 'a:' + t.local : '?'
      stack.push(tag)
      const path = stack.join('/')
      if (path === shape) {
        inside = false
        hidden = false
      }
      if (path === shape + '/p:nvSpPr/p:cNvPr' && !['false', '0'].includes(attr(t, 'hidden', '0'))) hidden = true
      if (path === shape + '/p:nvSpPr/p:nvPr/p:ph' && attr(t, 'type') === 'body') {
        if (found || hidden) invalid()
        inside = found = true
      }
      if (!inside) return
      if (path === para + '/a:fld') invalid()
      if (path === para && paragraphs++ > 0) text += '\n'
      if (path === para + '/a:br') text += '\n'
      if (text.length > 4096) invalid()
    },
    () => {
      if (stack.join('/') === shape) inside = false
      stack.pop()
    },
    (s) => {
      if (inside && stack.join('/') === para + '/a:r/a:t') {
        text += s
        if (text.length > 4096) invalid()
      }
    },
  )
  return slideNotes.parse(text.trim() ? text : '')
}

function relationships(path: string) {
  const i = path.lastIndexOf('/') + 1
  return path.slice(0, i) + '_rels/' + path.slice(i) + '.rels'
}

export function pptxNotes(blob: Blob) {
  return withOffice(blob, async (files, read) => {
    const declared = officeTypes(await read('[content_types].xml', fileLimit / 2))
    checkRoot(await read('_rels/.rels', fileLimit), main)
    function part(path: string, type: string) {
      if (declared.get('/' + path) !== mime + type + '+xml') invalid()
      return read(path, 4 * fileLimit)
    }
    const targets = links(await read(relationships(main), fileLimit), main, 'slide')
    const paths = order(await part(main, 'presentation.main'), targets)
    const pages: string[] = []
    const seen = new Set<string>()
    for (const path of paths) {
      parseOffice(presentation, await part(path, 'slide'), 'sld', (n, t, parent) => {
        if (n === 'sld' && !parent && !['true', '1'].includes(attr(t, 'show', 'true'))) invalid()
      })
      const key = relationships(path)
      const notes = files.has(key) ? links(await read(key, fileLimit), path, 'notesSlide') : undefined
      if (!notes?.size) {
        pages.push('')
        continue
      }
      const target = notes.values().next().value
      if (!target || notes.size !== 1 || seen.has(target)) invalid()
      seen.add(target)
      const back = links(await read(relationships(target), fileLimit), target, 'slide')
      if (back.size !== 1 || back.values().next().value !== path) invalid()
      pages.push(body(await part(target, 'notesSlide')))
    }
    return pages
  })
}
