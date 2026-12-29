import { chmodSync, mkdirSync, mkdtempSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { initGitProject } from './agent-runs.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'
import { readDiff } from './run-diffs'

const race = vi.hoisted(() => ({ beforeDiff: null as (() => void) | null }))

vi.mock('./run-git', async (importOriginal) => {
  const original = await importOriginal<typeof import('./run-git')>()
  const gitUntrimmed: typeof original.gitUntrimmed = (repoCwd, args, ...rest) => {
    if (args.includes('--no-index')) {
      race.beforeDiff?.()
      race.beforeDiff = null
    }
    return original.gitUntrimmed(repoCwd, args, ...rest)
  }
  return { ...original, gitUntrimmed }
})

afterEach(() => {
  race.beforeDiff = null
})

it('compares the file that was checked when a link takes the place of its folder', () => {
  const { cwd, workspace, checkpoints } = openCheckpoints(initGitProject('one'))
  mkdirSync(join(cwd, 'data'))
  writeFileSync(join(cwd, 'data/note.txt'), 'inside\n')
  const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
  writeFileSync(join(outside, 'note.txt'), 'secret\n')
  const replace = vi.fn(() => {
    renameSync(join(cwd, 'data'), join(cwd, 'moved'))
    // A junction needs no special rights on Windows.
    symlinkSync(outside, join(cwd, 'data'), 'junction')
  })
  race.beforeDiff = replace
  const before = readdirSync(workspace().runDir)
  const diff = readDiff(workspace(), checkpoints, { type: 'run', path: 'data/note.txt' })
  expect(replace).toHaveBeenCalledOnce()
  expect(diff).toMatchObject({ ok: true, files: [{ status: 'added', patch: '@@ -0,0 +1 @@\n+inside' }] })
  expect(readdirSync(workspace().runDir)).toEqual(before)
})

it.skipIf(process.platform === 'win32')('still says when only the permissions of a file changed', () => {
  const { cwd, workspace, checkpoints } = openCheckpoints(initGitProject('one'))
  chmodSync(join(cwd, 'app/page.tsx'), 0o755)
  expect(readDiff(workspace(), checkpoints, { type: 'run', path: 'app/page.tsx' })).toMatchObject({
    files: [{ status: 'edited', patch: null, note: 'Only the permissions changed.' }]
  })
})
