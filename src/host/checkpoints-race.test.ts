import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { initGitProject } from './agent-runs.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'

const race = vi.hoisted(() => ({ beforeStore: null as (() => void) | null }))

vi.mock('./run-git', async (importOriginal) => {
  const original = await importOriginal<typeof import('./run-git')>()
  const git: typeof original.git = (repoCwd, args, ...rest) => {
    if (args.includes('--stdin-paths')) {
      race.beforeStore?.()
      race.beforeStore = null
    }
    return original.git(repoCwd, args, ...rest)
  }
  return { ...original, git }
})

afterEach(() => {
  race.beforeStore = null
})

it('restores the right version of a file that the agent wrote while an earlier diff was read', () => {
  const { cwd, workspace, checkpoints } = openCheckpoints(initGitProject('one'))
  const file = join(cwd, 'app/page.tsx')
  const write = vi.fn(() => writeFileSync(file, 'version B\n'))
  writeFileSync(file, 'version A\n')
  race.beforeStore = write
  checkpoints.tree(workspace())
  expect(write).toHaveBeenCalledTimes(1)

  writeFileSync(file, 'version A\n')
  expect(checkpoints.save(workspace(), 'undone')).toEqual({ ok: true })
  writeFileSync(file, 'version C\n')
  expect(checkpoints.restore(workspace(), 'undone')).toEqual({ ok: true })
  expect(readFileSync(file, 'utf8')).toBe('version A\n')
})
