import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createAgentRunHost } from './agent-runs'
import { commitAll, initGitProject } from './agent-runs.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'

const disk = vi.hoisted(() => ({
  /** The places where nothing can be moved to. */
  refuses: null as ((to: string) => boolean) | null,
  /** The paths that cannot be deleted. */
  keeps: null as ((path: string) => boolean) | null,
  /** Nothing changes on the disk after the first file was moved out of the copy, as when the app is killed there. */
  diesAfterMove: false,
  dead: false
}))

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>()
  const checkAlive = (): void => {
    if (disk.dead) {
      throw new Error('The app is gone.')
    }
  }
  const checkDelete = (path: unknown): void => {
    checkAlive()
    if (disk.keeps?.(String(path))) {
      throw new Error('The file is in use.')
    }
  }
  const renameSync: typeof original.renameSync = (from, to) => {
    checkAlive()
    if (disk.refuses?.(String(to))) {
      throw new Error('The file is in use.')
    }
    original.renameSync(from, to)
    disk.dead = disk.diesAfterMove && /[\\/]taken[\\/]/.test(String(to))
  }
  const rmSync: typeof original.rmSync = (path, options) => {
    checkDelete(path)
    original.rmSync(path, options)
  }
  const unlinkSync: typeof original.unlinkSync = (path) => {
    checkDelete(path)
    original.unlinkSync(path)
  }
  const copyFileSync: typeof original.copyFileSync = (from, to, mode) => {
    checkAlive()
    original.copyFileSync(from, to, mode)
  }
  return { ...original, renameSync, rmSync, unlinkSync, copyFileSync }
})

function freeDisk(): void {
  Object.assign(disk, { refuses: null, keeps: null, diesAfterMove: false, dead: false })
}

afterEach(freeDisk)

const paths = ['a.txt', 'lib/b.txt']

/** A run of a project with two files to edit. */
function openTwoFiles() {
  const project = initGitProject('one')
  mkdirSync(join(project, 'lib'))
  paths.forEach((path) => writeFileSync(join(project, path), 'earlier\n'))
  commitAll(project)
  return { project, ...openCheckpoints(project) }
}

/** The same run after it edited both files, and after a restore that failed because of `breakDisk`. */
function failRestore(breakDisk: (cwd: string) => void) {
  const { project, host, runsDir, id, cwd, workspace, checkpoints } = openTwoFiles()
  expect(checkpoints.save(workspace(), 'before')).toEqual({ ok: true })
  paths.forEach((path) => writeFileSync(join(cwd, path), `newer ${path}\n`))
  breakDisk(cwd)
  const result = checkpoints.restore(workspace(), 'before')
  freeDisk()
  const error = result.ok ? '' : result.error
  expect(host.stop(id)).toMatchObject({ ok: true })
  // Only what is on the disk counts, as after a restart.
  const restarted = createAgentRunHost({ runsDir })
  return {
    project,
    cwd,
    error,
    keptAt: (path: string): string =>
      error.split(`${path} could not be put back and is kept at `)[1]?.split('. ')[0] ?? '',
    restoreAgain: () => checkpoints.restore(restarted.workspace(id)!, 'before'),
    accept: () => {
      restarted.refreshReview(id)
      return restarted.accept(id, project)
    },
    discard: () => restarted.discard(id)
  }
}

/** From the second file on, nothing can be moved into the isolated copy. */
function refuseMoves(cwd: string): void {
  let blocked = false
  disk.refuses = (to) => {
    blocked ||= to === join(cwd, 'lib/b.txt')
    return blocked && paths.some((path) => to === join(cwd, path))
  }
}

const REFUSAL = 'Accept is refused until you go back to a message again'
const refused = { ok: false, error: expect.stringContaining(REFUSAL) }

it('says where each file is kept when a failed restore cannot be undone, and refuses Accept', () => {
  const { project, error, keptAt, accept } = failRestore(refuseMoves)
  expect(error).toContain('The file is in use.')
  expect(error).toContain(REFUSAL)
  for (const path of paths) {
    expect(readFileSync(keptAt(path), 'utf8')).toBe(`newer ${path}\n`)
  }
  const answer = accept()
  expect(answer).toMatchObject(refused)
  const folder = /are kept in (.+?taken)\./.exec(answer.ok ? '' : answer.error)?.[1]
  expect(folder).toBeDefined()
  expect(keptAt('a.txt')).toContain(folder)
  expect(paths.map((path) => readFileSync(join(project, path), 'utf8'))).toEqual(['earlier\n', 'earlier\n'])
})

it('refuses Accept when the undo cannot delete the older file that is in the way', () => {
  const { project, cwd, keptAt, accept } = failRestore((folder) => {
    refuseMoves(folder)
    disk.keeps = (path) => path === join(folder, 'a.txt')
  })
  // Something is at the path, but it is not the edit of the agent.
  expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('earlier\n')
  expect(accept()).toMatchObject(refused)
  expect(readFileSync(keptAt('a.txt'), 'utf8')).toBe('newer a.txt\n')
  expect(existsSync(join(project, 'lib/b.txt'))).toBe(true)
})

it('refuses Accept when the restore was cut off after the first file was moved', () => {
  const { project, cwd, accept } = failRestore(() => {
    disk.diesAfterMove = true
  })
  expect(paths.filter((path) => !existsSync(join(cwd, path)))).toHaveLength(1)
  expect(accept()).toMatchObject(refused)
  expect(paths.map((path) => readFileSync(join(project, path), 'utf8'))).toEqual(['earlier\n', 'earlier\n'])
})

it('accepts again after a later restore that worked, and keeps the files of the failed one', () => {
  const { cwd, keptAt, restoreAgain, accept } = failRestore(refuseMoves)
  expect(accept()).toMatchObject(refused)
  expect(restoreAgain()).toEqual({ ok: true })
  expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('earlier\n')
  expect(readFileSync(keptAt('a.txt'), 'utf8')).toBe('newer a.txt\n')
  expect(accept()).toMatchObject({ ok: true, changed: [] })
})

it('discards a run with files that could not be put back', () => {
  const { project, keptAt, accept, discard } = failRestore(refuseMoves)
  expect(accept()).toMatchObject(refused)
  expect(discard()).toMatchObject({ ok: true })
  expect(existsSync(keptAt('a.txt'))).toBe(false)
  expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('earlier\n')
})

it('accepts after a restore that worked, also when its folder can be neither renamed nor deleted', () => {
  const { project, host, id, cwd, workspace, checkpoints } = openTwoFiles()
  rmSync(join(cwd, 'a.txt'))
  expect(checkpoints.save(workspace(), 'without')).toEqual({ ok: true })
  writeFileSync(join(cwd, 'a.txt'), 'newer\n')
  disk.refuses = (to) => to.includes('unused-')
  disk.keeps = (path) => /restore-[^\\/]*$/.test(path)
  expect(checkpoints.restore(workspace(), 'without')).toEqual({ ok: true })
  freeDisk()
  expect(readdirSync(workspace().runDir).filter((name) => name.startsWith('restore-'))).toHaveLength(1)
  expect(host.stop(id)).toMatchObject({ ok: true })
  expect(host.accept(id, project)).toMatchObject({ ok: true, changed: ['a.txt'] })
})
