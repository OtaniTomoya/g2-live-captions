import { containsStoredKey, escapedStoredKey, type Settings } from './config'
import { longToken, scriptContainsSecret } from './secret-formats'

// Use the prose rules for Basic and Token, while rejecting known secrets even
// when a recognizer inserts invisible characters and spaces between syllables.
export function backupCredential(value: string, settings: Settings) {
  const visible = value.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
  return (
    containsStoredKey(value, settings) ||
    escapedStoredKey(value, settings) ||
    containsStoredKey(visible, settings) ||
    escapedStoredKey(visible, settings) ||
    containsStoredKey(visible.replace(/\s/gu, ''), settings) ||
    scriptContainsSecret(value) ||
    (visible !== value && scriptContainsSecret(visible)) ||
    visible.search(longToken) >= 0
  )
}
