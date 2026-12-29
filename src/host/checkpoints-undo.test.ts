import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChatRewindRequest } from '../shared/chat'
import { createAgentRunHost } from './agent-runs'
import { commitAll, git, initGitProject, writeNextFiles } from './agent-runs.fixtures'
import { CHAT, openChat, say, scripted } from './chat.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'

const disk = vi.hoisted(() => ({
  /** The places where nothing can be moved to. */
  refuses: null as ((to: string) => boolean) | null,
  /** The paths that cannot be deleted. */
  keeps: null as ((path: string) => boolean) | null,
  /** The files that cannot be written. */
  unwritable: null as ((path: string) => boolean) | null,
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
  const writeFileSync: typeof original.writeFileSync = (file, data, options) => {
    if (disk.unwritable?.(String(file))) {
      throw new Error('The disk is full.')
    }
    original.writeFileSync(file, data, options)
  }
  return { ...original, renameSync, rmSync, unlinkSync, copyFileSync, writeFileSync }
})

function freeDisk(): void {
  Object.assign(disk, { refuses: null, keeps: null, unwritable: null, diesAfterMove: false, dead: false })
}

afterEach(freeDisk)

const paths = ['a.txt', 'lib/b.txt']

/** A project with two files to edit. */
function initTwoFiles(): string {
  const project = initGitProject('one')
  mkdirSync(join(project, 'lib'))
  paths.forEach((path) => writeFileSync(join(project, path), 'earlier\n'))
  commitAll(project)
  return project
}

function openTwoFiles() {
  const project = initTwoFiles()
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

const REFUSAL = 'Accept and new messages are refused until you go back to a message again'
const refused = { ok: false, error: expect.stringContaining(REFUSAL) }

it('keeps the opened folder of a monorepo when a restore or its undo leaves it empty', () => {
  const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-'))
  writeNextFiles(join(repo, 'apps/web'), 'one')
  commitAll(repo)
  const { cwd, workspace, checkpoints } = openCheckpoints(join(repo, 'apps/web'))
  const empty = (): void => readdirSync(cwd).forEach((name) => rmSync(join(cwd, name), { recursive: true }))
  expect(checkpoints.save(workspace(), 'full')).toEqual({ ok: true })
  empty()
  expect(checkpoints.save(workspace(), 'empty')).toEqual({ ok: true })
  mkdirSync(join(cwd, 'new/deep'), { recursive: true })
  mkdirSync(join(cwd, '../other'))
  writeFileSync(join(cwd, 'new/deep/a.txt'), 'x\n')
  writeFileSync(join(cwd, '../other/b.txt'), 'x\n')
  expect(checkpoints.restore(workspace(), 'empty')).toEqual({ ok: true })
  expect(readdirSync(cwd)).toEqual([])
  expect(readdirSync(join(cwd, '..'))).toEqual(['web'])

  // The first file is written, and the restore fails at the second one.
  disk.refuses = (to) => to === join(cwd, 'package.json')
  expect(checkpoints.restore(workspace(), 'full')).toMatchObject({ ok: false })
  expect(readdirSync(cwd)).toEqual([])
})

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

it('refuses Accept and names the file when only a file that the restore wrote could not be deleted', () => {
  const { project, cwd, error, accept } = failRestore((folder) => {
    rmSync(join(folder, 'a.txt'))
    disk.refuses = (to) => /[\\/]taken[\\/].*b\.txt$/.test(to)
    disk.keeps = (path) => path === join(folder, 'a.txt')
  })
  // The agent had deleted the first file, and the edit of the second one is still in the copy.
  expect(paths.map((path) => readFileSync(join(cwd, path), 'utf8'))).toEqual(['earlier\n', 'newer lib/b.txt\n'])
  expect(error).toContain('a.txt could not be deleted again.')
  const answer = accept()
  expect(answer).toMatchObject(refused)
  const refusal = answer.ok ? '' : answer.error
  expect(refusal).toContain('It could not delete these files again: a.txt.')
  for (const text of [error, refusal]) {
    expect(text).not.toContain('kept')
  }
  expect(paths.map((path) => readFileSync(join(project, path), 'utf8'))).toEqual(['earlier\n', 'earlier\n'])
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

it('undoes a restore and says why when the mark of an earlier failed one cannot be deleted', () => {
  const { cwd, keptAt, restoreAgain, accept } = failRestore(refuseMoves)
  const before = paths.map((path) => existsSync(join(cwd, path)))
  disk.keeps = (path) => /[\\/]unfinished$/.test(path) && keptAt('a.txt').startsWith(join(path, '..'))
  const blocked = restoreAgain()
  freeDisk()
  expect(blocked).toEqual({ ok: false, error: expect.stringContaining('earlier restore') })
  expect(blocked).toMatchObject({ error: expect.stringContaining('The file is in use.') })
  expect(paths.map((path) => existsSync(join(cwd, path)))).toEqual(before)
  // The message and its restore are still there, so the user can try again.
  expect(accept()).toMatchObject(refused)
  expect(restoreAgain()).toEqual({ ok: true })
  expect(accept()).toMatchObject({ ok: true, changed: [] })
})

it('still refuses Accept when the mark of an earlier failed restore cannot be written again', () => {
  const { cwd, keptAt, restoreAgain, accept } = failRestore(refuseMoves)
  const before = paths.map((path) => existsSync(join(cwd, path)))
  const isMark = (path: string): boolean => /[\\/]unfinished$/.test(path)
  const isEarlier = (path: string): boolean => keptAt('a.txt').startsWith(join(path, '..'))
  disk.keeps = (path) => isMark(path) && !isEarlier(path)
  disk.refuses = (to) => to.includes('unused-')
  let failedWrites = 0
  disk.unwritable = (path) => {
    if (!isMark(path) || !isEarlier(path)) {
      return false
    }
    failedWrites += 1
    // From here on the restore could delete its own mark, which is the last one.
    Object.assign(disk, { keeps: null, refuses: null })
    return true
  }
  expect(restoreAgain()).toMatchObject({ ok: false })
  freeDisk()
  expect(failedWrites).toBe(1)
  expect(paths.map((path) => existsSync(join(cwd, path)))).toEqual(before)
  expect(accept()).toMatchObject(refused)
  expect(restoreAgain()).toEqual({ ok: true })
  expect(accept()).toMatchObject({ ok: true, changed: [] })
})

it('undoes a restore whose own mark can be neither deleted nor moved away', () => {
  const { cwd, workspace, checkpoints } = openTwoFiles()
  expect(checkpoints.save(workspace(), 'before')).toEqual({ ok: true })
  writeFileSync(join(cwd, 'a.txt'), 'newer\n')
  disk.keeps = (path) => /[\\/]unfinished$/.test(path)
  disk.refuses = (to) => to.includes('unused-')
  expect(checkpoints.restore(workspace(), 'before')).toMatchObject({ ok: false })
  freeDisk()
  expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('newer\n')
  expect(checkpoints.restore(workspace(), 'before')).toEqual({ ok: true })
  expect(readdirSync(workspace().runDir).filter((name) => /^(restore|unused)-/.test(name))).toEqual([])
})

it('still warns about the files of the first failed restore when a second one fails and takes nothing', () => {
  const { cwd, keptAt, restoreAgain, accept } = failRestore(refuseMoves)
  refuseMoves(cwd)
  disk.keeps = (path) => path === join(cwd, 'a.txt')
  const second = restoreAgain()
  freeDisk()
  const answer = accept()
  for (const result of [second, answer]) {
    expect(result).toMatchObject(refused)
    expect(result).toMatchObject({ error: expect.stringContaining('Discard also ends this, but deletes the kept files.') })
  }
  const error = second.ok ? '' : second.error
  expect(error).toContain('a.txt could not be deleted again.')
  expect(error).not.toContain('could not be put back')
  expect(readFileSync(keptAt('a.txt'), 'utf8')).toBe('newer a.txt\n')
})

it('refuses a new message like Accept until a restore works, and saves no checkpoint for it', async () => {
  const project = initTwoFiles()
  const agent = scripted((context) => {
    say(context, 'Done')
    paths.forEach((path) => writeFileSync(join(context.cwd, path), `newer ${path}\n`))
  })
  const { send, request, runs, waitFor, chatEvents } = await openChat([agent], {}, project)
  expect(await send('First')).toEqual({ ok: true })
  await waitFor('session.ended')
  const { id: runId, cwd } = (await runs())[0]!
  const started = chatEvents.map(({ event }) => event).find((event) => event.type === 'chat.started')
  const checkpointId = started?.type === 'chat.started' ? started.checkpointId : undefined
  const rewind = async (fields: Partial<ChatRewindRequest> = {}) => {
    const answer = await request({
      type: 'chat.rewind',
      chatId: CHAT,
      root: project,
      runId,
      checkpointId,
      history: [],
      revertFiles: true,
      ...fields
    })
    return answer.type === 'chat.rewound' ? answer.result : null
  }
  const accept = () => request({ type: 'agent-run.accept', runId })
  const refs = () => git(project, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/carbonide'])
  const saved = refs()
  expect(saved).toContain(checkpointId)

  refuseMoves(cwd)
  expect(await rewind()).toMatchObject(refused)
  freeDisk()
  const accepted = await accept()
  const error = accepted.type === 'agent-run.rejected' ? accepted.error : ''
  expect(error).toContain(REFUSAL)
  expect(await send('Second', { runId })).toEqual({ ok: false, error, keepMessage: true })
  expect(refs()).toBe(saved)
  expect(agent.turns).toHaveLength(1)

  // Without the files, the only checkpoint would leave the thread and nothing could end the restore.
  expect((await runs())[0]).toMatchObject({ restoreUnfinished: true })
  const withoutFiles = { revertFiles: false }
  expect(await rewind(withoutFiles)).toEqual({ ok: false, error })
  // A message without a checkpoint, and a thread that the host does not know after a restart.
  const noCheckpoint = { ...withoutFiles, runId: undefined, checkpointId: undefined }
  expect(await rewind(noCheckpoint)).toEqual({ ok: false, error })
  expect(await rewind({ ...noCheckpoint, chatId: randomUUID(), threadRunId: runId })).toEqual({ ok: false, error })

  // The error names folders and files, so a window with another project does not get it.
  const other = initGitProject('other')
  await request({ type: 'project.open', path: other })
  for (const named of [{ runId }, { runId: undefined, threadRunId: runId }]) {
    const fromOther = { ...withoutFiles, ...named, chatId: randomUUID(), root: other }
    expect(await rewind(fromOther)).toEqual({ ok: true, note: null })
  }
  await request({ type: 'project.open', path: project })

  expect(await rewind()).toMatchObject({ ok: true })
  // The run has no edits any more.
  expect(await runs()).toEqual([])
  expect(await send('Second', { runId })).toEqual({ ok: true })
  await waitFor('session.ended', 1)
  await runs()
  expect(agent.turns).toHaveLength(2)
  expect(await accept()).toMatchObject({ type: 'agent-run.accepted' })
  expect(paths.map((path) => readFileSync(join(project, path), 'utf8'))).toEqual(paths.map((path) => `newer ${path}\n`))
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
