import { act, renderHook, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLayoutEffect, useRef } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SkillsApi, SkillsCheck } from '../../shared/skills'
import { SkillsDialog } from './SkillsDialog'
import { useSkills, type SkillsDialogKind } from './skills'

const ROOT = '/tmp/mini-next'
/** Where the project path leads. */
const FOLDER = '/work/mini-next'
const TEXT = 'Follow the `update` skill.'
const MISSING: SkillsCheck = {
  root: ROOT,
  folder: FOLDER,
  version: 2,
  offer: 'add',
  ask: true,
  changes: [
    { path: '.carbon/skills/update/SKILL.md', action: 'create', hash: null, older: false, text: 'The update skill' },
    { path: 'AGENTS.md', action: 'edit', hash: 'a1', older: false, text: TEXT }
  ],
  paste: null,
  agentsLocked: null,
  removals: [],
  notices: ['Codex reads AGENTS.override.md instead.']
}
/** What the host gets back from the offer: every change with its action and hash, without the text. */
const APPROVED = [
  { path: '.carbon/skills/update/SKILL.md', action: 'create', hash: null },
  { path: 'AGENTS.md', action: 'edit', hash: 'a1' }
]
const THERE: SkillsCheck = {
  ...MISSING,
  offer: 'none',
  ask: false,
  changes: [],
  removals: [
    { path: 'AGENTS.md', action: 'edit', hash: 'a1', differs: false },
    { path: '.carbon/skills/update/SKILL.md', action: 'delete', hash: 'b2', differs: true }
  ]
}

const api = {
  check: vi.fn<SkillsApi['check']>(),
  add: vi.fn<SkillsApi['add']>(),
  remove: vi.fn<SkillsApi['remove']>(),
  notNow: vi.fn<SkillsApi['notNow']>()
}
const report = vi.fn<(line: string) => void>()
const fail = vi.fn<(error: string | null, fromGitCheck?: boolean) => void>()
const clearGitCheckError = vi.fn<() => void>()
let ask: (kind: SkillsDialogKind) => void
let refresh: () => void
let shown: () => SkillsCheck | null

/** By the title of a dialog, whether it had the focus as soon as it was on the page. */
const hadFocusAtOnce = new Map<string, boolean>()

function Window({ root }: { root: string | null }): React.ReactElement {
  const currentProject = useRef(root)
  currentProject.current = root
  const skills = useSkills(api, root, currentProject, report, fail, clearGitCheckError)
  ask = skills.ask
  refresh = skills.refresh
  shown = () => skills.state
  // Runs in the commit that puts a dialog on the page, before any useEffect.
  useLayoutEffect(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const title = dialog?.querySelector('h2')?.textContent
    if (dialog && title && !hadFocusAtOnce.has(title)) {
      hadFocusAtOnce.set(title, dialog.contains(document.activeElement))
    }
  })
  return <SkillsDialog skills={skills} hidden={false} />
}

beforeEach(() => {
  vi.resetAllMocks()
  hadFocusAtOnce.clear()
  api.check.mockResolvedValue(MISSING)
  api.add.mockResolvedValue({ ok: true, changed: ['AGENTS.md'] })
  api.remove.mockResolvedValue({ ok: true, changed: ['AGENTS.md'] })
  api.notNow.mockResolvedValue(undefined)
})

describe('SkillsDialog', () => {
  it('waits for the map, then lists the files with their exact text', async () => {
    const { rerender } = render(<Window root={null} />)
    expect(api.check).not.toHaveBeenCalled()
    rerender(<Window root={ROOT} />)
    const dialog = await screen.findByRole('dialog', { name: 'Add the brief skills to this project?' })
    expect(dialog).toHaveTextContent('on your own plan. Carbonide itself sends no code anywhere.')
    expect(dialog).toHaveTextContent('.carbon/skills/update/SKILL.md new file')
    expect(dialog).toHaveTextContent('AGENTS.md adds this at the end')
    expect(within(dialog).getByText(TEXT)).toBeVisible()
    expect(within(dialog).getByText('The update skill')).toBeInTheDocument()
    expect(dialog).toHaveTextContent('Codex reads AGENTS.override.md instead.')
    expect(within(dialog).getAllByRole('button').map((button) => button.textContent)).toEqual(['Not now', 'Add files'])
    expect(api.add).not.toHaveBeenCalled()
  })

  it('does not call a script that came with the project an older Carbonide text', async () => {
    const path = '.carbon/skills/update/scripts/briefs.mjs'
    const script = { path, action: 'overwrite' as const, hash: 'c3', older: false, text: 'The script' }
    api.check.mockResolvedValue({ ...MISSING, changes: [script, ...MISSING.changes] })
    render(<Window root={ROOT} />)
    const dialog = await screen.findByRole('dialog', { name: 'Add the brief skills to this project?' })
    expect(dialog).toHaveTextContent(`${path} replaces a different file that is already there`)
    expect(within(dialog).getByText('The script')).toBeInTheDocument()
    expect(dialog).not.toHaveTextContent('older Carbonide text')
  })

  it('calls Carbonide\'s own older files and block older', async () => {
    const changes = MISSING.changes.map((change) => ({ ...change, older: true }))
    api.check.mockResolvedValue({
      ...MISSING,
      offer: 'update',
      changes: [{ ...changes[0]!, action: 'overwrite', hash: 'b2' }, changes[1]!]
    })
    render(<Window root={ROOT} />)
    const dialog = await screen.findByRole('dialog', { name: 'Update the brief skills in this project?' })
    expect(dialog).toHaveTextContent('.carbon/skills/update/SKILL.md replaces the older Carbonide text')
    expect(dialog).toHaveTextContent('AGENTS.md replaces the older Carbonide text')
  })

  it('adds the files it showed after a yes', async () => {
    render(<Window root={ROOT} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Add files' }))
    expect(api.add).toHaveBeenCalledExactlyOnceWith(ROOT, FOLDER, APPROVED)
    await waitFor(() => expect(report).toHaveBeenCalledWith('Added AGENTS.md'))
    expect(api.notNow).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it.each(['Not now', 'Escape'])('changes nothing after %s and remembers it', async (answer) => {
    render(<Window root={ROOT} />)
    const button = await screen.findByRole('button', { name: 'Not now' })
    await (answer === 'Escape' ? userEvent.keyboard('{Escape}') : userEvent.click(button))
    expect(api.notNow).toHaveBeenCalledExactlyOnceWith(FOLDER, 2)
    expect(api.add).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('says what was added when a write fails', async () => {
    const error = 'AGENTS.md could not be written: EACCES. These were added: a.'
    api.add.mockResolvedValue({ ok: false, changed: ['a'], error })
    render(<Window root={ROOT} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Add files' }))
    await waitFor(() => expect(fail).toHaveBeenCalledWith(error))
  })

  it('does not ask by itself when the files are there or the answer was no', async () => {
    api.check.mockResolvedValue(THERE)
    const { rerender } = render(<Window root={ROOT} />)
    await waitFor(() => expect(report).toHaveBeenCalledWith('Codex reads AGENTS.override.md instead.'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    api.check.mockResolvedValue({ ...MISSING, ask: false })
    rerender(<Window root="/tmp/other" />)
    await waitFor(() => expect(api.check).toHaveBeenCalledWith('/tmp/other'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    act(() => ask('offer'))
    expect(await screen.findByRole('button', { name: 'Add files' })).toBeInTheDocument()
  })

  it('says why there is nothing to add when no file is there', async () => {
    const notice = 'Carbonide leaves .carbon/skills/update/SKILL.md alone: .carbon/skills is a symlink.'
    api.check.mockResolvedValue({ ...THERE, removals: [], notices: [notice] })
    render(<Window root={ROOT} />)
    await waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(notice))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it.each([
    ['files to add', { ...MISSING, ask: false }],
    ['text to paste', { ...THERE, removals: [], paste: { path: 'AGENTS.md', reason: 'it is too large', text: TEXT } }]
  ])('leaves the notices to the dialog when there are %s', async (_what, state) => {
    api.check.mockResolvedValue(state)
    render(<Window root={ROOT} />)
    await act(async () => undefined)
    expect(report).not.toHaveBeenCalled()
    act(() => ask('offer'))
    expect(await screen.findByRole('dialog')).toHaveTextContent('Codex reads AGENTS.override.md instead.')
  })

  it.each([
    ['the reason of the host', () => Promise.resolve({ error: 'Open the project again.' }), 'Open the project again.'],
    ['that the check failed', () => Promise.reject(new Error('No answer')), 'The brief skills could not be checked.']
  ])('says %s when a command cannot open its question', async (_what, answer, error) => {
    api.check.mockImplementation(answer)
    render(<Window root={ROOT} />)
    await act(async () => undefined)
    expect(fail).not.toHaveBeenCalled()
    act(() => ask('remove'))
    await waitFor(() => expect(fail.mock.calls).toEqual([[null], [error]]))
    expect(report).toHaveBeenCalledExactlyOnceWith(error)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('clears the error when the same command works later', async () => {
    api.check.mockResolvedValue({ error: 'Open the project again.' })
    render(<Window root={ROOT} />)
    await act(async () => ask('remove'))
    expect(fail).toHaveBeenLastCalledWith('Open the project again.')
    api.check.mockResolvedValue(THERE)
    await act(async () => ask('remove'))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(fail).toHaveBeenLastCalledWith(null)
  })

  it('shows no error when the host closed the project before the window left it', async () => {
    api.check.mockResolvedValue(null)
    render(<Window root={ROOT} />)
    await act(async () => ask('remove'))
    expect(api.check).toHaveBeenCalledTimes(2)
    expect(fail).toHaveBeenCalledExactlyOnceWith(null)
    expect(report).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('offers an update, and removes only after a yes', async () => {
    api.check.mockResolvedValue({ ...THERE, ask: true, offer: 'update', changes: MISSING.changes })
    render(<Window root={ROOT} />)
    expect(await screen.findByRole('button', { name: 'Update files' })).toBeInTheDocument()
    act(() => ask('remove'))
    const dialog = await screen.findByRole('dialog', { name: 'Remove the brief skills?' })
    expect(dialog).toHaveTextContent('AGENTS.md (only the Carbonide block)')
    expect(api.remove).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove files' }))
    expect(api.remove).toHaveBeenCalledExactlyOnceWith(ROOT, FOLDER, [
      { path: 'AGENTS.md', action: 'edit', hash: 'a1' },
      { path: '.carbon/skills/update/SKILL.md', action: 'delete', hash: 'b2' }
    ])
  })

  it('says that it deletes the files, which ones differ, and where it takes out only the block', async () => {
    api.check.mockResolvedValue({
      ...THERE,
      removals: [
        { path: '.github/copilot-instructions.md', action: 'edit', hash: 'a1', differs: true },
        { path: 'AGENTS.md', action: 'delete', hash: 'a1', differs: false },
        { path: '.claude/rules/carbonide-briefs.md', action: 'delete', hash: 'a1', differs: false },
        { path: '.carbon/skills/update/SKILL.md', action: 'delete', hash: 'a1', differs: true }
      ]
    })
    render(<Window root={ROOT} />)
    await waitFor(() => expect(report).toHaveBeenCalled())
    act(() => ask('remove'))
    const dialog = await screen.findByRole('dialog', { name: 'Remove the brief skills?' })
    expect(within(dialog).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '.github/copilot-instructions.md (only the Carbonide block) differs from this version of Carbonide',
      'AGENTS.md',
      '.claude/rules/carbonide-briefs.md',
      '.carbon/skills/update/SKILL.md differs from this version of Carbonide'
    ])
    expect(dialog).toHaveTextContent('This deletes the listed files, with any changes made to them. The briefs stay.')
    expect(dialog).not.toHaveTextContent('only what Carbonide added')
  })

  it('moves the focus to the Remove question when it takes the place of the offer', async () => {
    api.check.mockResolvedValue({ ...THERE, ask: true, offer: 'update', changes: MISSING.changes })
    render(<Window root={ROOT} />)
    await screen.findByRole('button', { name: 'Update files' })
    act(() => ask('remove'))
    const dialog = await screen.findByRole('dialog', { name: 'Remove the brief skills?' })
    // A dialog that takes the focus a moment later would leave a key press to the page.
    expect(hadFocusAtOnce.get('Remove the brief skills?')).toBe(true)
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.remove).not.toHaveBeenCalled()
  })

  it('shows the text to paste when AGENTS.md is left alone', async () => {
    const paste = { path: 'AGENTS.md', reason: 'it is a link to a file outside the project', text: TEXT }
    api.check.mockResolvedValue({ ...THERE, paste, agentsLocked: { reason: paste.reason, textIn: 'AGENTS.md' } })
    render(<Window root={ROOT} />)
    await waitFor(() => expect(report).toHaveBeenCalled())
    act(() => ask('offer'))
    const dialog = await screen.findByRole('dialog', { name: 'Add the text to AGENTS.md yourself' })
    expect(dialog).toHaveTextContent('because it is a link to a file outside the project')
    expect(within(dialog).getByText(TEXT)).toBeVisible()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    expect(api.add).not.toHaveBeenCalled()
  })

  it('names the file that a link in git leads to, and not AGENTS.md, as the place to paste', async () => {
    const reason = 'git records it as a link to CLAUDE.md'
    const paste = { path: 'CLAUDE.md', reason, text: TEXT }
    api.check.mockResolvedValue({ ...THERE, paste, agentsLocked: { reason, textIn: 'CLAUDE.md' } })
    render(<Window root={ROOT} />)
    await waitFor(() => expect(report).toHaveBeenCalled())
    act(() => ask('offer'))
    const dialog = await screen.findByRole('dialog', { name: 'Add the text to CLAUDE.md yourself' })
    expect(dialog).toHaveTextContent(
      `Carbonide does not change AGENTS.md, because ${reason}. You can paste this text into CLAUDE.md:`
    )
    act(() => ask('remove'))
    expect(await screen.findByRole('dialog', { name: 'Remove the brief skills?' })).toHaveTextContent(
      `AGENTS.md is left alone, because ${reason}. If CLAUDE.md has the Carbonide text, take it out yourself.`
    )
  })

  it('says after adding the other files that AGENTS.md was left alone, and not the file to paste into', async () => {
    const reason = 'git records it as a link to CLAUDE.md'
    const changes = MISSING.changes.slice(0, 1)
    const paste = { path: 'CLAUDE.md', reason, text: TEXT }
    api.check.mockResolvedValue({ ...MISSING, changes, paste, agentsLocked: { reason, textIn: 'CLAUDE.md' } })
    render(<Window root={ROOT} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Add files' }))
    expect(api.add).toHaveBeenCalledExactlyOnceWith(ROOT, FOLDER, APPROVED.slice(0, 1))
    await waitFor(() =>
      expect(report).toHaveBeenCalledWith(expect.stringMatching(/^AGENTS\.md was left alone, because git records it as a link to CLAUDE\.md\./))
    )
  })

  it.each([
    ['names the command with the text to paste', ROOT, ''],
    ['leaves that command out when another project is open by then', '/tmp/other', `${ROOT}: `],
    ['leaves that command out when no project is open by then', null, `${ROOT}: `]
  ])('%s', async (_what, openRoot, prefix) => {
    const reason = 'it is a link to a file outside the project'
    const paste = { path: 'AGENTS.md', reason, text: TEXT }
    const changes = MISSING.changes.slice(0, 1)
    api.check.mockResolvedValueOnce({ ...MISSING, changes, paste, agentsLocked: { reason, textIn: 'AGENTS.md' } })
    api.check.mockResolvedValue({ ...THERE, root: openRoot ?? ROOT, notices: [] })
    let answer = (): void => undefined
    api.add.mockReturnValue(
      new Promise((resolve) => (answer = () => resolve({ ok: true, changed: ['.carbon/skills/update/SKILL.md'] })))
    )
    const { rerender } = render(<Window root={ROOT} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Add files' }))
    rerender(<Window root={openRoot} />)
    await act(async () => answer())
    const hint =
      openRoot === ROOT ? ' Choose "Add brief skills" in the command palette to see the text to paste.' : ''
    expect(report.mock.calls).toEqual([
      [`${prefix}Added .carbon/skills/update/SKILL.md`],
      [`${prefix}AGENTS.md was left alone, because ${reason}.${hint}`]
    ])
  })

  it.each([
    ['offer', 'Add files', 'add'],
    ['remove', 'Remove files', 'remove']
  ] as const)('only reports a late error after the project was closed, for %s', async (kind, button, method) => {
    api.check.mockResolvedValue({ ...MISSING, ask: false, removals: THERE.removals, notices: [] })
    let answer = (): void => undefined
    api[method].mockReturnValue(
      new Promise((resolve) => (answer = () => resolve({ ok: false, changed: [], error: 'Refused.' })))
    )
    const { rerender } = render(<Window root={ROOT} />)
    await act(async () => ask(kind))
    await userEvent.click(await screen.findByRole('button', { name: button }))
    rerender(<Window root={null} />)
    fail.mockClear()
    await act(async () => answer())
    expect(report.mock.calls).toEqual([[`${ROOT}: Refused.`]])
    expect(fail).not.toHaveBeenCalled()
  })

  it('only says why AGENTS.md is left alone when there is no file to paste into', async () => {
    const agentsLocked = { reason: 'git records it as a link', textIn: null }
    const notice = 'Carbonide leaves AGENTS.md alone, because git records it as a link.'
    api.check.mockResolvedValue({ ...MISSING, changes: MISSING.changes.slice(0, 1), notices: [notice], agentsLocked })
    render(<Window root={ROOT} />)
    const dialog = await screen.findByRole('dialog', { name: 'Add the brief skills to this project?' })
    expect(dialog).toHaveTextContent(notice)
    expect(dialog).not.toHaveTextContent('paste')
    api.check.mockResolvedValue({ ...THERE, agentsLocked })
    act(() => ask('remove'))
    const remove = await screen.findByRole('dialog', { name: 'Remove the brief skills?' })
    expect(remove).toHaveTextContent('AGENTS.md is left alone, because git records it as a link.')
    expect(remove).not.toHaveTextContent('take it out yourself')
  })

  it.each(['offer', 'remove'] as const)('shows why nothing can be changed when git could not be read, for %s', async (kind) => {
    const gitError = 'Carbonide could not read git.'
    api.check.mockResolvedValue({ ...THERE, removals: [], notices: [gitError], gitError })
    render(<Window root={ROOT} />)
    await waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(gitError))
    expect(fail).not.toHaveBeenCalled()
    await act(async () => ask(kind))
    expect(fail.mock.calls).toEqual([[null], [gitError, true]])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens no second question when an open one was answered with yes in the meantime', async () => {
    const state: SkillsCheck = { ...THERE, ask: true, offer: 'update', changes: MISSING.changes }
    api.check.mockResolvedValue(state)
    api.add.mockReturnValue(new Promise(() => undefined))
    render(<Window root={ROOT} />)
    const confirm = await screen.findByRole('button', { name: 'Update files' })
    let answer = (): void => undefined
    api.check.mockReturnValueOnce(new Promise((resolve) => (answer = () => resolve(state))))
    act(() => ask('remove'))
    await userEvent.click(confirm)
    await act(async () => answer())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(report).toHaveBeenCalledExactlyOnceWith(
      'The brief skills are being changed. Choose the command again when that is done.'
    )
  })

  it.each([
    ['succeeded', { ok: true as const, changed: ['AGENTS.md'] }],
    ['was refused', { ok: false as const, changed: [], error: 'Refused.' }]
  ])('drops the checks that were sent before an Add that %s, and sends one new check', async (_end, result) => {
    api.add.mockResolvedValue(result)
    render(<Window root={ROOT} />)
    const confirm = await screen.findByRole('button', { name: 'Add files' })
    const answers: Array<() => void> = []
    const waiting = (): Promise<SkillsCheck> => new Promise((resolve) => answers.push(() => resolve(MISSING)))
    api.check.mockImplementationOnce(waiting).mockImplementationOnce(waiting).mockResolvedValue(THERE)
    act(() => ask('offer'))
    act(() => refresh())
    const sent = api.check.mock.calls.length
    await userEvent.click(confirm)
    await waitFor(() => expect(shown()).toEqual(THERE))
    expect(api.check).toHaveBeenCalledTimes(sent + 1)

    expect(answers).toHaveLength(2)
    await act(async () => answers.forEach((answer) => answer()))
    expect(shown()).toEqual(THERE)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.check).toHaveBeenCalledTimes(sent + 1)
    expect(report).toHaveBeenLastCalledWith(
      'Another change to the brief skills ended in the meantime. Choose the command again.'
    )

    // A command that is chosen after that works again.
    act(() => ask('remove'))
    expect(await screen.findByRole('dialog', { name: 'Remove the brief skills?' })).toBeInTheDocument()
  })

  it('clears an earlier error only when a command is chosen', async () => {
    api.check.mockResolvedValue({ ...MISSING, ask: false })
    render(<Window root={ROOT} />)
    await act(async () => undefined)
    act(() => ask('offer'))
    expect(fail).toHaveBeenCalledExactlyOnceWith(null)
    await userEvent.click(await screen.findByRole('button', { name: 'Add files' }))
    await waitFor(() => expect(report).toHaveBeenCalledWith('Added AGENTS.md'))
    // Neither the answered check nor the finished command clears an error that arrived since.
    expect(fail).toHaveBeenCalledOnce()
  })

  it('offers the files before an agent is asked for briefs, only when one that it needs is not there', async () => {
    const pointer = MISSING.changes.slice(1)
    api.check.mockResolvedValue({ ...MISSING, ask: false, changes: pointer })
    const { result } = renderHook(() => useSkills(api, ROOT, { current: ROOT }, report, fail, clearGitCheckError))
    await act(async () => expect(await result.current.ensure()).toBe(true))
    expect(result.current.asking).toBeNull()

    api.check.mockResolvedValue({ ...MISSING, ask: false })
    await act(async () => expect(await result.current.ensure()).toBe(false))
    expect(result.current.asking?.kind).toBe('offer')
    expect(api.add).not.toHaveBeenCalled()

    // Adding the files would not help, so it does not offer that.
    act(() => result.current.cancel())
    api.check.mockResolvedValue({ ...MISSING, ask: false, askRefusal: 'Git ignores .carbon/briefs.' })
    await act(async () => expect(await result.current.ensure()).toBe(false))
    expect(result.current.asking).toBeNull()
    expect(fail).toHaveBeenLastCalledWith('Git ignores .carbon/briefs.')

    api.check.mockResolvedValue({ error: 'Open the project again.' })
    await act(async () => expect(await result.current.ensure()).toBe(false))
    expect(fail).toHaveBeenLastCalledWith('Open the project again.')
  })

  it('closes when the project changes, and ignores a late answer about the old one', async () => {
    let answer: (state: SkillsCheck) => void = () => undefined
    api.check.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    api.check.mockResolvedValue({ ...THERE, root: '/tmp/other' })
    const { result, rerender } = renderHook(
      ({ root }) => useSkills(api, root, { current: root }, report, fail, clearGitCheckError),
      { initialProps: { root: ROOT } }
    )
    rerender({ root: '/tmp/other' })
    await act(async () => answer(MISSING))
    expect(result.current.asking).toBeNull()
    expect(result.current.state?.root).toBe('/tmp/other')
    expect(api.notNow).not.toHaveBeenCalled()
  })
})
