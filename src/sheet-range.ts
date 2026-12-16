export function point(ref: string) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(ref)
  if (!match?.[1] || !match[2]) throw new Error('range')
  let col = 0
  for (const c of match[1]) col = col * 26 + c.charCodeAt(0) - 64
  const row = Number(match[2])
  if (col > 16384 || row > 1048576) throw new Error('range')
  return { col, row }
}
