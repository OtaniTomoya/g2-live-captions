import { find } from 'linkifyjs'
export function hasDisplayLink(value: string) {
  const text = value.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '')
  // Treat hierarchical URIs and known opaque URI schemes as links.
  // URL.canParse alone would also classify ordinary headings as custom schemes.
  if (
    /(?:^|[^a-z0-9+.-])(?:https?|wss?|data|javascript|file|blob|mailto|tel|sms|smsto|mms|ftp|urn|about|geo|intent|facetime(?:-audio)?|sip|sips|callto|magnet|news|ssh|webcal|maps|itms-apps|shortcuts|x-apple-reminderkit|imessage|skype):\S/iu.test(
      text,
    )
  )
    return true
  if (/[a-z][a-z0-9+.-]*:\//i.test(text)) return true
  // Also cover unlisted and international domains followed by paths.
  // Numeric scores like 3.5/5 have no alphabetic top-level domain.
  if (/[\p{L}\d-]\.(?:\p{L}{2,63}|xn--[\da-z-]+)[/?#]/iu.test(text)) return true
  return find(text).length > 0
}
