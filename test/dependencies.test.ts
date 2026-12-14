import { expect, it } from 'vitest'
import manifest from '../package.json'
import lock from '../package-lock.json'

type Dependencies = Partial<Record<'dependencies' | 'devDependencies' | 'optionalDependencies', Record<string, string>>>

const declared: Dependencies = manifest
const root: Dependencies = lock.packages['']
const packages: Record<string, { version?: string }> = lock.packages

it('pins every direct dependency to the exact version resolved in the lockfile', () => {
  for (const group of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
    expect(root[group]).toEqual(declared[group])
    for (const [name, spec] of Object.entries(declared[group] ?? {})) {
      expect(spec, name).toBe(packages[`node_modules/${name}`]?.version)
    }
  }
})
