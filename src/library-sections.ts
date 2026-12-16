export function cite(excerpt: { position: number; text: string }, quote: string) {
  const { position, text } = excerpt
  if (!Number.isSafeInteger(position) || position < 1 || !quote.trim() || /\p{Cs}/u.test(quote) || /\p{Cs}/u.test(text))
    throw Error('citation')
  const at = text.indexOf(quote)
  if (at < 0) throw Error('citation')
  const repeated = text.indexOf(quote, at + 1) >= 0
  const start = repeated ? position : position + Array.from(text.slice(0, at)).length
  const end = start + Array.from(repeated ? text : quote).length - 1
  return { start, end, repeated }
}

type Request = { position: number; text: string; quote: string }
export function sections(body: string, excel: boolean, requests: Request[]) {
  const events: { at: number; visit: (i: number, label: () => string) => void }[] = []
  const results = requests.map((req) => {
    const hit = { ...cite(req, req.quote), first: '', last: '' }
    events.push(
      {
        at: req.position,
        visit: (i) => {
          if (!body.startsWith(req.text, i)) throw Error('source')
        },
      },
      {
        at: hit.start,
        visit: (_, label) => {
          hit.first = label()
        },
      },
      {
        at: hit.end,
        visit: (_, label) => {
          hit.last = label()
        },
      },
    )
    return hit
  })
  events.sort((a, b) => a.at - b.at)
  let next = 0,
    pos = 1,
    i = 0,
    line = 1,
    begin = 0,
    sheet = '',
    ordinal = 0
  function label() {
    if (!excel) return line + '行目'
    const tab = body.indexOf('\t', begin)
    return line + '行目　' + sheet + '　' + (body.startsWith('シート\t', begin) ? '見出し' : body.slice(begin, tab))
  }
  for (const c of body) {
    if (i === begin && excel && body.startsWith('シート\t', begin)) {
      const end = body.indexOf('\n', i)
      const title: unknown = JSON.parse(body.slice(i + 4, end < 0 ? undefined : end))
      if (typeof title !== 'string' || !title) throw Error('sheet')
      sheet = ++ordinal + '　' + title
    }
    while (events[next]?.at === pos) events[next++]!.visit(i, label)
    if (next === events.length) break
    i += c.length
    pos++
    if (c === '\n' || (c === '\r' && body[i] !== '\n')) {
      begin = i
      line++
    }
  }
  if (next !== events.length) throw Error('source')
  return results
}
