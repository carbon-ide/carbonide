import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { initGitProject } from './agent-runs.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'

const disk = vi.hoisted(() => ({ refuses: null as ((to: string) => boolean) | null }))

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>()
  const renameSync: typeof original.renameSync = (from, to) => {
    if (disk.refuses?.(String(to))) {
      throw new Error('The file is in use.')
    }
    original.renameSync(from, to)
  }
  return { ...original, renameSync }
})

afterEach(() => {
  disk.refuses = null
})

it('says where each file is when a failed restore cannot be undone', () => {
  const { cwd, workspace, checkpoints } = openCheckpoints(initGitProject('one'))
  const paths = ['a.txt', 'lib/b.txt']
  mkdirSync(join(cwd, 'lib'))
  paths.forEach((path) => writeFileSync(join(cwd, path), 'earlier\n'))
  expect(checkpoints.save(workspace(), 'before')).toEqual({ ok: true })
  paths.forEach((path) => writeFileSync(join(cwd, path), `newer ${path}\n`))

  // From the second file on, nothing can be moved into the isolated copy.
  let blocked = false
  disk.refuses = (to) => {
    blocked ||= to === join(cwd, 'lib/b.txt')
    return blocked && paths.some((path) => to === join(cwd, path))
  }
  const result = checkpoints.restore(workspace(), 'before')
  const error = result.ok ? '' : result.error
  expect(error).toContain('The file is in use.')
  expect(error).toContain('before you accept or discard the run')
  for (const path of paths) {
    const kept = error.split(`${path} is now `)[1]?.split(/, |\. /)[0] ?? ''
    expect(readFileSync(kept, 'utf8')).toBe(`newer ${path}\n`)
  }
})
