import { expect, it } from 'vitest'
import { folderPermission, graphScope, returnedScope } from '../../worker/onedrive/limits'

it.each([folderPermission, graphScope, 'offline_access ' + graphScope, folderPermission + ' offline_access'])(
  'accepts only delegated app folder access %s',
  (value) => {
    expect(returnedScope.parse(value)).toBe(graphScope)
  },
)
it.each([
  undefined,
  null,
  '',
  'offline_access',
  'Files.ReadWrite',
  'Files.ReadWrite.All',
  graphScope + ' User.Read',
  'openid ' + graphScope,
  graphScope + ' ' + folderPermission,
  'https://example.invalid/' + folderPermission,
])('rejects unexpected Microsoft grants %#', (value) => {
  expect(returnedScope.safeParse(value).success).toBe(false)
})
