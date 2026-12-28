import { z } from 'zod'
export const login = z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/)
export const repo = z
  .string()
  .regex(/^[a-zA-Z0-9_.-]{1,100}$/)
  .refine((s) => s !== '.' && s !== '..')
export const branch = z
  .string()
  .min(1)
  .max(255)
  .refine((s) => !/[\p{C}\s?#%\\]/u.test(s) && !s.split('/').some((v) => !v || v === '.' || v === '..'))
const id = z.int().positive()
export const githubDestination = z.strictObject({ owner: login, repo, ownerId: id, repoId: id, branch })
export type GithubDestination = z.infer<typeof githubDestination>

export const githubToken = z.string().regex(/^github_pat_[A-Za-z0-9_]{32,244}$/)
export function sameDestination(a: GithubDestination, b: GithubDestination) {
  return (
    a.ownerId === b.ownerId &&
    a.repoId === b.repoId &&
    a.owner === b.owner &&
    a.repo === b.repo &&
    a.branch === b.branch
  )
}

export const githubRecord = z
  .strictObject({
    destination: githubDestination,
    actionsDisabledFor: githubDestination,
    apiKey: githubToken,
    revision: z.uuidv4(),
  })
  .refine((row) => sameDestination(row.destination, row.actionsDisabledFor))
