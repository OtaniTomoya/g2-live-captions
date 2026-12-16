export function hasVisibleText(value: string) {
  return value.replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, '').trim().length > 0
}
export const fileLimit = 1024 * 1024
export function textProblem(text: string) {
  if (text.length > fileLimit || new TextEncoder().encode(text).byteLength > fileLimit)
    return '1 MiB以下の資料を選んでください。'
  if (!hasVisibleText(text)) return '本文が空です。'
  if (/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(text.replace(/[\r\n\t]/g, '')))
    return '本文に使用できない制御文字が含まれています。'
  return ''
}
