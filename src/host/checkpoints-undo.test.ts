import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { commitAll, initGitProject } from './agent-runs.fixtures'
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

const paths = ['a.txt', 'lib/b.txt']

/** A run that edited two files of the project, after a restore that failed and could not be undone. */
function failUndo() {
  const project = initGitProject('one')
  mkdirSync(join(project, 'lib'))
  paths.forEach((path) => writeFileSync(join(project, path), 'earlier\n'))
  commitAll(project)
  const { host, id, cwd, workspace, checkpoints } = openCheckpoints(project)
  expect(checkpoints.save(workspace(), 'before')).toEqual({ ok: true })
  paths.forEach((path) => writeFileSync(join(cwd, path), `newer ${path}\n`))

  // From the second file on, nothing can be moved into the isolated copy.
  let blocked = false
  disk.refuses = (to) => {
    blocked ||= to === join(cwd, 'lib/b.txt')
    return blocked && paths.some((path) => to === join(cwd, path))
  }
  const result = checkpoints.restore(workspace(), 'before')
  disk.refuses = null
  const error = result.ok ? '' : result.error
  const keptAt = (path: string): string =>
    error.split(`${path} is kept at `)[1]?.split(` and belongs at ${join(cwd, path)}`)[0] ?? ''
  return { project, host, id, cwd, error, keptAt }
}

it('says where each file is and where it belongs when a failed restore cannot be undone', () => {
  const { cwd, error, keptAt } = failUndo()
  expect(error).toContain('The file is in use.')
  expect(error).toContain('Before Accept, put each of them back at its path in the isolated copy')
  expect(error).toContain('Accept removes every file from the open project that is missing there')
  expect(error).toContain('Copying them to another folder is only enough before Discard.')
  for (const path of paths) {
    expect(error).toContain(`and belongs at ${join(cwd, path)}`)
    expect(readFileSync(keptAt(path), 'utf8')).toBe(`newer ${path}\n`)
  }
})

it('does not remove a file on Accept that was put back at its path, but removes one that was not', () => {
  const { project, host, id, cwd, keptAt } = failUndo()
  renameSync(keptAt('a.txt'), join(cwd, 'a.txt'))
  expect(host.stop(id)).toMatchObject({ ok: true })
  host.refreshReview(id)
  expect(host.accept(id, project)).toMatchObject({ ok: true })
  expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('newer a.txt\n')
  expect(existsSync(join(project, 'lib/b.txt'))).toBe(false)
})
