import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { initGitProject } from './agent-runs.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'

const race = vi.hoisted(() => ({
  beforeStore: null as (() => void) | null,
  afterStore: null as (() => void) | null
}))

vi.mock('./run-git', async (importOriginal) => {
  const original = await importOriginal<typeof import('./run-git')>()
  const git: typeof original.git = (repoCwd, args, ...rest) => {
    const stores = args.includes('--stdin-paths')
    if (stores) {
      race.beforeStore?.()
      race.beforeStore = null
    }
    const result = original.git(repoCwd, args, ...rest)
    if (stores) {
      race.afterStore?.()
      race.afterStore = null
    }
    return result
  }
  return { ...original, git }
})

afterEach(() => {
  Object.assign(race, { beforeStore: null, afterStore: null })
})

it.each([
  ['that the agent wrote', false],
  ['that the agent wrote and put back', true]
])('restores the right version of a file %s while an earlier diff was read', (_name, putsBack) => {
  const { cwd, workspace, checkpoints } = openCheckpoints(initGitProject('one'))
  const file = join(cwd, 'app/page.tsx')
  const write = vi.fn((text: string) => writeFileSync(file, text))
  writeFileSync(file, 'version A\n')
  race.beforeStore = () => write('version B\n')
  race.afterStore = putsBack ? () => write('version A\n') : null
  checkpoints.tree(workspace())
  expect(write).toHaveBeenCalledTimes(putsBack ? 2 : 1)

  writeFileSync(file, 'version A\n')
  expect(checkpoints.save(workspace(), 'undone')).toEqual({ ok: true })
  writeFileSync(file, 'version C\n')
  expect(checkpoints.restore(workspace(), 'undone')).toEqual({ ok: true })
  expect(readFileSync(file, 'utf8')).toBe('version A\n')
})
