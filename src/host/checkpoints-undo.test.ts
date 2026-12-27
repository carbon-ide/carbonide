import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createAgentRunHost } from './agent-runs'
import { commitAll, initGitProject } from './agent-runs.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'

const disk = vi.hoisted(() => ({
  /** The places where nothing can be moved to. */
  refuses: null as ((to: string) => boolean) | null,
  /** The paths that cannot be deleted. */
  keeps: null as ((path: string) => boolean) | null
}))

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>()
  const renameSync: typeof original.renameSync = (from, to) => {
    if (disk.refuses?.(String(to))) {
      throw new Error('The file is in use.')
    }
    original.renameSync(from, to)
  }
  const rmSync: typeof original.rmSync = (path, options) => {
    if (disk.keeps?.(String(path))) {
      throw new Error('The file is in use.')
    }
    original.rmSync(path, options)
  }
  return { ...original, renameSync, rmSync }
})

afterEach(() => {
  disk.refuses = null
  disk.keeps = null
})

const paths = ['a.txt', 'lib/b.txt']

/** A run of a project with two files to edit. */
function openTwoFiles() {
  const project = initGitProject('one')
  mkdirSync(join(project, 'lib'))
  paths.forEach((path) => writeFileSync(join(project, path), 'earlier\n'))
  commitAll(project)
  return { project, ...openCheckpoints(project) }
}

/** The same run after it edited both files, and after a restore that failed and could not be undone. */
function failUndo() {
  const { project, host, runsDir, id, cwd, workspace, checkpoints } = openTwoFiles()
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
  return { project, host, runsDir, id, cwd, error, keptAt }
}

it('says where each file is and where it belongs when a failed restore cannot be undone', () => {
  const { cwd, error, keptAt } = failUndo()
  expect(error).toContain('The file is in use.')
  expect(error).toContain('Accept is refused until each of them is back at its path in the isolated copy')
  for (const path of paths) {
    expect(error).toContain(`and belongs at ${join(cwd, path)}`)
    expect(readFileSync(keptAt(path), 'utf8')).toBe(`newer ${path}\n`)
  }
})

it('refuses Accept until each file is back at its path or its kept file is removed', () => {
  const { project, runsDir, id, cwd, keptAt, ...failed } = failUndo()
  expect(failed.host.stop(id)).toMatchObject({ ok: true })
  // The kept files are still known after a restart.
  const host = createAgentRunHost({ runsDir })
  const refusal = (): string => {
    host.refreshReview(id)
    const result = host.accept(id, project)
    return result.ok ? '' : result.error
  }
  for (const path of paths) {
    expect(refusal()).toContain(`${path} is kept at ${keptAt(path)} and belongs at ${join(cwd, path)}`)
  }
  expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('earlier\n')

  renameSync(keptAt('a.txt'), join(cwd, 'a.txt'))
  expect(refusal()).not.toContain('a.txt is kept')
  expect(refusal()).toContain('lib/b.txt is kept')
  expect(existsSync(join(project, 'lib/b.txt'))).toBe(true)

  rmSync(keptAt('lib/b.txt'))
  expect(refusal()).toBe('')
  expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('newer a.txt\n')
  expect(existsSync(join(project, 'lib/b.txt'))).toBe(false)
})

it('discards a run with files that could not be put back', () => {
  const { project, host, id, keptAt } = failUndo()
  expect(host.stop(id)).toMatchObject({ ok: true })
  expect(host.accept(id, project)).toMatchObject({ ok: false })
  expect(host.discard(id)).toMatchObject({ ok: true })
  expect(existsSync(keptAt('a.txt'))).toBe(false)
  expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('earlier\n')
})

it('accepts after a restore that worked, also when the replaced files cannot be deleted', () => {
  const { project, host, id, cwd, workspace, checkpoints } = openTwoFiles()
  rmSync(join(cwd, 'a.txt'))
  expect(checkpoints.save(workspace(), 'without')).toEqual({ ok: true })
  writeFileSync(join(cwd, 'a.txt'), 'newer\n')
  disk.keeps = (path) => path.includes('unused-')
  expect(checkpoints.restore(workspace(), 'without')).toEqual({ ok: true })
  disk.keeps = null
  expect(host.stop(id)).toMatchObject({ ok: true })
  expect(host.accept(id, project)).toMatchObject({ ok: true, changed: ['a.txt'] })
})
