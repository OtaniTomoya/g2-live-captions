import { z } from 'zod'

export const folderPermission = 'Files.ReadWrite.AppFolder'
export const graphScope = 'https://graph.microsoft.com/' + folderPermission
const delegated = z.enum([folderPermission, graphScope])
export const returnedScope = z
  .string()
  .transform((s) => s.split(' '))
  .pipe(
    z.union([
      z.tuple([delegated]),
      z.tuple([delegated, z.literal('offline_access')]),
      z.tuple([z.literal('offline_access'), delegated]),
    ]),
  )
  .transform(() => graphScope)
