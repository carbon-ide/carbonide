import { mkdtempSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { canCreateSymlink } from '../host/agent-runs.fixtures'
import { IPC_CHANNELS } from '../shared/ipc'
import type { SkillsState } from '../shared/skills'
import { CARBONIDE_DARK } from '../shared/themes'
import type { HostRuntime } from './host'
import { registerIpc } from './ipc'
import { testStore } from './mcp.fixtures'
import { createNewProjects } from './new-projects'
import { declinedSkills, declineSkills, shouldAsk } from './skills'
import { createThemeFiles } from './theme-files'

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()
}))

vi.mock('electron', () => ({
  BrowserWindow: class {},
  dialog: {},
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, handler)
    },
    on: () => undefined
  }
}))

/** Windows needs a permission for links. */
const LINKS = canCreateSymlink()
const folder = (): string => mkdtempSync(join(tmpdir(), 'carbonide-answers-'))
const stateOf = (root: string, fields: Partial<SkillsState> = {}): SkillsState => ({
  root,
  folder: root,
  version: 2,
  offer: 'add',
  changes: [],
  paste: null,
  agentsLocked: null,
  removals: [],
  notices: [],
  ...fields
})

describe('the saved answer', () => {
  it('holds per project and per person', () => {
    const [gene, teammate, project, other] = [folder(), folder(), folder(), folder()]
    declineSkills(gene, project, 1)
    expect(declinedSkills(gene, project)).toBe(1)
    expect(declinedSkills(gene, other)).toBeNull()
    expect(declinedSkills(teammate, project)).toBeNull()
    expect(readdirSync(project)).toEqual([])
  })

  it.skipIf(!LINKS)('does not count for another project that a link in place of the folder leads to', () => {
    const [person, project, other] = [folder(), folder(), folder()]
    renameSync(project, `${project}-old`)
    symlinkSync(other, project)
    declineSkills(person, project, 1)
    expect(declinedSkills(person, project)).toBe(1)
    expect(declinedSkills(person, other)).toBeNull()
  })

  it('counts as not given when it cannot be read', () => {
    const [person, project] = [folder(), folder()]
    declineSkills(person, project, 1)
    const [name] = readdirSync(join(person, 'skills'))
    writeFileSync(join(person, 'skills', name ?? ''), 'null')
    expect(declinedSkills(person, project)).toBeNull()
  })

  it('stops the question for good, and an update until the next version', () => {
    const add = stateOf('/a')
    const update = stateOf('/a', { offer: 'update' })
    expect([null, 0, 1, 2].map((declined) => shouldAsk(add, declined))).toEqual([true, false, false, false])
    expect([null, 0, 1, 2].map((declined) => shouldAsk(update, declined))).toEqual([true, true, true, false])
    expect(shouldAsk(stateOf('/a', { offer: 'none' }), null)).toBe(false)
  })
})

describe('skills IPC', () => {
  let person: string
  let root: string
  const host = {
    getProject: vi.fn(),
    checkSkills: vi.fn(),
    addSkills: vi.fn(),
    removeSkills: vi.fn(),
    onAgentRunsUpdated: vi.fn()
  }
  const call = (channel: string, ...args: unknown[]): Promise<unknown> | undefined => handlers.get(channel)?.({}, ...args)

  beforeEach(() => {
    vi.resetAllMocks()
    ;[person, root] = [folder(), folder()]
    host.getProject.mockResolvedValue(root)
    host.checkSkills.mockResolvedValue(stateOf(root))
    host.addSkills.mockResolvedValue({ ok: true, changed: ['AGENTS.md'] })
    host.removeSkills.mockResolvedValue({ ok: true, changed: ['AGENTS.md'] })
    registerIpc({
      userDataDir: person,
      host: { ...host, provideChatSetup: () => undefined } as unknown as HostRuntime,
      onUnsavedTheme: () => undefined,
      getWindow: () => null,
      mcp: testStore(person),
      terminals: { root: () => null, running: async () => [], hold: () => () => undefined, closeAll: async () => undefined },
      newProjects: createNewProjects({ userDataDir: person, home: person, samplePath: person }),
      themes: {
        state: () => ({ active: CARBONIDE_DARK, themes: [], problems: [], font: 'Spline Sans Mono' }),
        folder: person,
        files: createThemeFiles({ folder: person, themes: () => [], changed: () => undefined }),
        restoreFolder: vi.fn(),
        settingsChanged: vi.fn()
      }
    })
  })

  it('asks until the user says "Not now", and only for an opened project', async () => {
    expect(await call(IPC_CHANNELS.skillsCheck, root)).toMatchObject({ ask: true })
    await call(IPC_CHANNELS.skillsNotNow, '/somewhere/else', 2)
    await call(IPC_CHANNELS.skillsNotNow, root, 'x')
    expect(readdirSync(person)).toEqual([])
    await call(IPC_CHANNELS.skillsNotNow, root, 2)
    expect(await call(IPC_CHANNELS.skillsCheck, root)).toMatchObject({ ask: false, offer: 'add' })
    expect(host.addSkills).not.toHaveBeenCalled()
  })

  it.skipIf(!LINKS).each([
    ['"Not now"', 2, (asked: string) => call(IPC_CHANNELS.skillsNotNow, asked, 2)],
    ['a removal', 0, (asked: string, link: string) => call(IPC_CHANNELS.skillsRemove, link, asked)]
  ])('saves %s for the folder of the question, also when the link moved and was checked again', async (_what, saved, answer) => {
    const other = folder()
    const link = join(folder(), 'link')
    symlinkSync(root, link)
    host.checkSkills.mockResolvedValue(stateOf(link, { folder: root }))
    await call(IPC_CHANNELS.skillsCheck, link)
    unlinkSync(link)
    symlinkSync(other, link)
    host.checkSkills.mockResolvedValue(stateOf(link, { folder: other }))
    await call(IPC_CHANNELS.skillsCheck, link)
    await answer(root, link)
    expect(declinedSkills(person, root)).toBe(saved)
    expect(declinedSkills(person, other)).toBeNull()
  })

  it.skipIf(!LINKS)('names both the project and the folder of the question to the host', async () => {
    const link = join(folder(), 'link')
    symlinkSync(root, link)
    const changes = [
      { path: 'AGENTS.md', action: 'edit', hash: 'a1' },
      { path: '.carbon/skills/update/SKILL.md', action: 'create', hash: null }
    ]
    await call(IPC_CHANNELS.skillsAdd, link, root, changes)
    expect(host.addSkills).toHaveBeenCalledExactlyOnceWith(link, root, changes)
    await call(IPC_CHANNELS.skillsRemove, link, root, changes)
    expect(host.removeSkills).toHaveBeenCalledExactlyOnceWith(link, root, changes)
  })

  it('does not ask again after a removal', async () => {
    await call(IPC_CHANNELS.skillsCheck, root)
    expect(await call(IPC_CHANNELS.skillsRemove, root, root)).toEqual({ ok: true, changed: ['AGENTS.md'] })
    expect(await call(IPC_CHANNELS.skillsCheck, root)).toMatchObject({ ask: false })
  })

  it('passes on why the host did not check, and still saves an answer to the question before', async () => {
    await call(IPC_CHANNELS.skillsCheck, root)
    const refusal = { error: 'The project path now leads to another folder. Open the project again.' }
    host.checkSkills.mockResolvedValue(refusal)
    expect(await call(IPC_CHANNELS.skillsCheck, root)).toEqual(refusal)
    await call(IPC_CHANNELS.skillsNotNow, root, 2)
    expect(declinedSkills(person, root)).toBe(2)
  })

  it('gives no error for a project that is not open', async () => {
    host.checkSkills.mockResolvedValue(null)
    expect(await call(IPC_CHANNELS.skillsCheck, root)).toBeNull()
  })

  it('returns a host failure instead of throwing, and passes on no approval that is not one', async () => {
    host.checkSkills.mockRejectedValue(new Error('Host process exited'))
    host.removeSkills.mockRejectedValue(new Error('Host process exited'))
    expect(await call(IPC_CHANNELS.skillsCheck, root)).toEqual({ error: 'The brief skills could not be checked.' })
    expect(await call(IPC_CHANNELS.skillsRemove, root, root)).toMatchObject({ ok: false, error: expect.stringContaining('exited') })
    const good = { path: 'AGENTS.md', action: 'edit', hash: null }
    for (const bad of [null, 1, { ...good, path: 1 }, { ...good, action: 'append' }, { path: 'AGENTS.md', action: 'edit' }]) {
      await call(IPC_CHANNELS.skillsAdd, root, root, [good, bad])
      expect(host.addSkills).toHaveBeenLastCalledWith(root, root, [])
    }
    await call(IPC_CHANNELS.skillsRemove, root, root, 'x')
    expect(host.removeSkills).toHaveBeenLastCalledWith(root, root, [])
  })
})
