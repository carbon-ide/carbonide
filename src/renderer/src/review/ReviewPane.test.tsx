import { act, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DiffFile } from '../../../shared/diff'
import type { AgentRunSnapshot } from '../../../shared/ipc'
import type { FileKind, WorkspaceFile, WorkspaceMethod, WorkspaceResult } from '../../../shared/workspace'
import { lines, log, memoryStore, setupRail } from '../threads/rail.fixture'

const FIRST = '11111111-1111-4111-8111-111111111111'
const SECOND = '22222222-2222-4222-8222-222222222222'

const RUN: AgentRunSnapshot = {
  id: 'run',
  projectRoot: '/tmp/one',
  cwd: '/runs/run',
  isolation: 'worktree',
  warning: null,
  status: 'review',
  changed: ['app/page.tsx'],
  changes: [],
  canonicalRoot: '/tmp/one',
  settled: null,
  copyLeft: false,
  backups: [],
  projectMissing: false
}

const PAGE: DiffFile = {
  path: 'app/page.tsx',
  status: 'edited',
  added: 1,
  removed: 1,
  patch: '@@ -1,2 +1,2 @@\n const title = 1\n-return <Old />\n+return <New />\n',
  note: null
}

const NOTES: DiffFile = {
  path: 'notes.md',
  status: 'added',
  added: 1,
  removed: 0,
  patch: '@@ -0,0 +1 @@\n+a new note\n',
  note: null
}

const textFile = (text: string, hash: string, fields: Partial<WorkspaceFile> = {}): WorkspaceFile => ({
  path: 'app/page.tsx',
  kind: 'text',
  text,
  hash,
  editable: true,
  note: null,
  ...fields
})

const ON_ITS_WAY = /^The answer is on its way/

/** Makes the host answer only when the test says so. */
function holdAnswer<Method extends WorkspaceMethod>(call: {
  mockImplementation: (work: () => Promise<WorkspaceResult<Method>>) => unknown
}) {
  let give: (result: WorkspaceResult<Method>) => void = () => undefined
  let fail: (error: Error) => void = () => undefined
  const held = new Promise<WorkspaceResult<Method>>((resolve, reject) => {
    give = resolve
    fail = reject
  })
  call.mockImplementation(() => held)
  return {
    give: (result: WorkspaceResult<Method>) => act(async () => give(result)),
    fail: () => act(async () => fail(new Error('Host process exited')))
  }
}

/** A thread with finished turns, each with a checkpoint. */
async function setup(prompts = ['Rename it'], runs = [RUN], store = memoryStore()) {
  const rail = await setupRail('/tmp/one', store, { runs })
  rail.workspace.diff.mockResolvedValue({ ok: true, files: [PAGE, NOTES] })
  let id = ''
  for (const [index, prompt] of prompts.entries()) {
    id = await rail.send(prompt)
    const checkpointId = [FIRST, SECOND][index]
    rail.publish({ chatId: id, event: { type: 'chat.started', runId: 'run', provider: 'claude', branch: null, checkpointId } })
    rail.emit(id, { type: 'text', text: `Did ${index + 1}, see \`app/page.tsx:2\`.` })
    rail.emit(id, { type: 'session.ended', reason: 'completed' })
  }
  const click = (name: string | RegExp, within_ = screen as Pick<typeof screen, 'getByRole'>) =>
    rail.user.click(within_.getByRole('button', { name }))
  const pane = () => within(screen.getByRole('region', { name: 'Changes and files' }))
  const file = (path: string) => within(pane().getByRole('region', { name: `Changes in ${path}` }))
  const pick = async (label: string, option: string | RegExp) => {
    await rail.user.click(pane().getByRole('combobox', { name: label }))
    await rail.user.click(pane().getByRole('option', { name: option }))
  }
  return { ...rail, id, click, pane, file, pick }
}

/** Opens the page of the run in the editor. */
async function setupEditor(text = 'one\n', hash = 'h1') {
  const rail = await setup()
  rail.workspace.read.mockResolvedValue({ ok: true, file: textFile(text, hash) })
  await rail.click('`app/page.tsx:2`')
  await rail.click('Edit')
  return { ...rail, editor: () => screen.getByRole('textbox', { name: 'Text of app/page.tsx' }) }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('the changes of a run', () => {
  it('shows what a turn changed before the user accepts, and lets them choose another comparison', async () => {
    const { user, workspace, click, file, pane, pick } = await setup(['Rename it', 'Add a note'])
    workspace.history.mockResolvedValue({
      ok: true,
      git: true,
      commits: [{ id: 'c'.repeat(40), title: 'Earlier work', at: 1 }],
      bases: ['main', 'next'],
      base: 'main'
    })
    await click('Open changes')
    const last = () => workspace.diff.mock.lastCall?.[0]
    expect(last()).toEqual({ runId: 'run', scope: { type: 'turn', checkpointId: SECOND }, hideWhitespace: false })
    expect(file('app/page.tsx').getByText('return <New />')).toBeInTheDocument()
    expect(file('app/page.tsx').getByText('return <Old />')).toBeInTheDocument()

    await pick('Changes', 'Turn 1: Rename it')
    expect(last()?.scope).toEqual({ type: 'turn', checkpointId: FIRST })
    await pick('Changes', 'Uncommitted changes')
    expect(last()?.scope).toEqual({ type: 'uncommitted' })
    await pick('Changes', 'Compared with a branch')
    expect(last()?.scope).toEqual({ type: 'branch', base: 'main' })
    await pick('Branch', 'next')
    expect(last()?.scope).toEqual({ type: 'branch', base: 'next' })
    await pick('Changes', 'Commit ccccccc: Earlier work')
    expect(last()?.scope).toEqual({ type: 'commit', commit: 'c'.repeat(40) })
    await user.click(pane().getByRole('checkbox', { name: 'Hide whitespace' }))
    expect(last()?.hideWhitespace).toBe(true)
  })

  it('opens the changes of the message that the user picks', async () => {
    const { workspace, user } = await setup(['Rename it', 'Add a note'])
    await user.click(within(log()).getAllByRole('button', { name: 'View changes' })[0]!)
    expect(workspace.diff.mock.lastCall?.[0].scope).toEqual({ type: 'turn', checkpointId: FIRST })
  })

  it('shows both sides next to each other, closes files, and finds text in a closed one', async () => {
    const { user, click, file, pane, pick } = await setup()
    await click('Open changes')
    await pick('Layout', 'Split')
    const row = file('app/page.tsx').getByText('return <Old />').closest('.diff__row')
    expect(row).toHaveTextContent('return <New />')

    await click(/^notes\.md/, file('notes.md'))
    expect(file('notes.md').queryByText('a new note')).not.toBeInTheDocument()
    await user.type(pane().getByLabelText('Find in changes'), 'RETURN')
    expect(pane().getByText('1 of 2')).toBeInTheDocument()
    await user.keyboard('{Enter}')
    expect(pane().getByText('2 of 2')).toBeInTheDocument()
    await user.clear(pane().getByLabelText('Find in changes'))
    await user.type(pane().getByLabelText('Find in changes'), 'new note')
    expect(file('notes.md').getByText('a new note').closest('.is-current')).not.toBeNull()
  })

  it('says why the changes cannot be shown', async () => {
    const { workspace, click } = await setup()
    workspace.diff.mockResolvedValue({ ok: false, error: 'That checkpoint no longer exists.' })
    await click('Open changes')
    expect(screen.getByRole('alert')).toHaveTextContent('That checkpoint no longer exists.')
  })
})

describe('review comments', () => {
  it('go with the next message as chips', async () => {
    const { api, user, click, file, pane } = await setup()
    await click('Open changes')
    await click('Comment on removed line 2 of app/page.tsx', file('app/page.tsx'))
    await user.type(screen.getByRole('textbox', { name: /^Comment on removed line 2/ }), 'Why remove this?')
    await click('Add comment')
    await click('Comment on line 2 of app/page.tsx', file('app/page.tsx'))
    await user.type(screen.getByRole('textbox', { name: /^Comment on line 2/ }), 'Use the old name')
    await click('Add comment')
    await click('Comment on notes.md', file('notes.md'))
    await user.type(screen.getByRole('textbox', { name: 'Comment on notes.md' }), 'Not needed')
    await click('Add comment')
    expect(pane().queryByRole('textbox', { name: /^Comment/ })).not.toBeInTheDocument()

    await click('Remove Comment: page.tsx:2 (removed)')
    expect(screen.getByText('Comment: page.tsx:2')).toBeInTheDocument()
    await click('Send')
    expect(api.send.mock.lastCall?.[0].prompt).toBe(
      [
        'Review comments:',
        '`app/page.tsx`, line 2:\n> return <New />\nUse the old name',
        '`notes.md`, whole file:\nNot needed'
      ].join('\n\n')
    )
    expect(screen.queryByText(/^Comment: /)).not.toBeInTheDocument()
  })

  it('can be about a line of a file', async () => {
    const { api, user, workspace, click } = await setup()
    workspace.read.mockResolvedValue({ ok: true, file: textFile('one\ntwo\n', 'h1') })
    await click('`app/page.tsx:2`')
    await click('Comment on line 1 of app/page.tsx')
    await user.type(screen.getByRole('textbox', { name: /^Comment on line 1/ }), 'Say more')
    await click('Add comment')
    await user.type(screen.getByLabelText('Message'), 'Please fix')
    await click('Send')
    expect(api.send.mock.lastCall?.[0].prompt).toBe(
      'Please fix\n\nReview comments:\n\n`app/page.tsx`, line 1:\n> one\nSay more'
    )
  })
})

describe('the files of a run', () => {
  it('opens from a link of the agent, from the changes and from the file list', async () => {
    const { user, workspace, click, file, pane } = await setup()
    workspace.files.mockResolvedValue({ ok: true, paths: ['app/layout.tsx', 'app/page.tsx'] })
    workspace.read.mockImplementation(async ({ path }) => ({ ok: true, file: textFile(`text of ${path}\nb\n`, 'h', { path }) }))
    await click('`app/page.tsx:2`')
    expect(workspace.read).toHaveBeenLastCalledWith({ runId: 'run', path: 'app/page.tsx' })
    expect(pane().getByText('b').closest('.is-current')).not.toBeNull()

    await click('All files')
    await user.type(pane().getByLabelText('Find a file'), 'layout')
    await click('app/layout.tsx', pane())
    expect(pane().getByText('text of app/layout.tsx')).toBeInTheDocument()

    await user.click(pane().getByRole('tab', { name: 'Changes' }))
    await click('Open notes.md', file('notes.md'))
    expect(pane().getByText('text of notes.md')).toBeInTheDocument()
  })

  it('opens from the preview of a link without a line, but not for a file outside of the project', async () => {
    const { files, workspace, id, emit, send, click, pane } = await setup()
    await send('Where else?')
    emit(id, { type: 'text', text: 'See `app/layout.tsx` and `/etc/hosts.txt`.' })
    workspace.read.mockImplementation(async ({ path }) => ({ ok: true, file: textFile('a\n', 'h', { path }) }))
    const show = (path: string, outside: boolean) =>
      files.preview.mockResolvedValue({
        ok: true,
        preview: { path, name: 'a file', outside, kind: 'text', text: 'read-only text', truncated: false }
      })
    show('/etc/hosts.txt', true)
    await click('`/etc/hosts.txt`')
    expect(await screen.findByText('read-only text')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open in Files' })).not.toBeInTheDocument()
    await click('Close')

    show('/runs/run/app/layout.tsx', false)
    await click('`app/layout.tsx`')
    expect(workspace.read).not.toHaveBeenCalled()
    await click('Open in Files')
    expect(screen.queryByText('read-only text')).not.toBeInTheDocument()
    expect(workspace.read).toHaveBeenLastCalledWith({ runId: 'run', path: '/runs/run/app/layout.tsx' })
    expect(pane().getByRole('button', { name: 'Edit' })).toBeInTheDocument()
  })

  it('reads the open project while there is no run, and offers no edit there', async () => {
    const { workspace, click, pane } = await setup([], [])
    workspace.files.mockResolvedValue({ ok: true, paths: ['app/page.tsx'] })
    workspace.read.mockResolvedValue({ ok: true, file: textFile('one\n', 'h', { editable: false, note: 'Read only.' }) })
    await click('Open changes and files')
    await click('app/page.tsx', pane())
    expect(workspace.read).toHaveBeenLastCalledWith({ runId: null, path: 'app/page.tsx' })
    expect(pane().getByText('Read only.')).toBeInTheDocument()
    expect(pane().queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
  })

  it('previews Markdown, JSON, HTML, CSV, PDF and ZIP', async () => {
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:preview'), revokeObjectURL: vi.fn() })
    )
    const { user, workspace, click, pane } = await setup()
    const show = async (kind: FileKind, fields: Partial<WorkspaceFile>) => {
      workspace.read.mockResolvedValue({ ok: true, file: textFile('', kind, { kind, ...fields }) })
      await click('Close changes and files')
      await click('Open changes and files')
      await user.click(screen.getByRole('tab', { name: 'Files' }))
      await click('app/page.tsx', pane())
    }
    workspace.files.mockResolvedValue({ ok: true, paths: ['app/page.tsx'] })
    await click('Open changes')

    await show('markdown', { text: '# Title\n\nSome **bold** <b>text</b>\n\n- one\n- two\n' })
    expect(pane().getByRole('heading', { name: 'Title' })).toBeInTheDocument()
    expect(pane().getByText('bold').tagName).toBe('STRONG')
    expect(pane().getByText(/<b>text<\/b>/)).toBeInTheDocument()
    expect(pane().getAllByRole('listitem')).toHaveLength(2)
    await click('Show source')
    expect(pane().getByText('# Title')).toBeInTheDocument()

    await show('json', { text: '{"a":[1]}' })
    expect(pane().getByText(/"a": \[/).textContent).toBe('{\n  "a": [\n    1\n  ]\n}')

    await show('html', { text: '<script>x</script>' })
    const page = pane().getByTitle('Preview of app/page.tsx')
    expect(page).toHaveAttribute('sandbox', '')
    expect(page).toHaveAttribute('srcdoc', '<script>x</script>')

    await show('csv', { text: 'name,note\nAda,"a, ""b"""\n' })
    expect(pane().getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['Ada', 'a, "b"'])

    await show('pdf', { text: undefined, data: btoa('%PDF'), editable: false })
    expect(await pane().findByTitle('Preview of app/page.tsx')).toHaveAttribute('src', 'blob:preview')

    await show('zip', { text: undefined, entries: [{ path: 'docs/a.txt', size: 2048 }], editable: false })
    expect(pane().getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['docs/a.txt', '2 KB'])
  })

  it('saves an edit with the line ends of the file', async () => {
    const { user, workspace, click, editor } = await setupEditor('one\r\ntwo\r\n')
    await user.clear(editor())
    await user.type(editor(), 'one{Enter}2{Enter}')
    workspace.read.mockResolvedValue({ ok: true, file: textFile('one\r\n2\r\n', 'h2') })
    await click('Save')
    expect(workspace.save).toHaveBeenCalledWith({ runId: 'run', path: 'app/page.tsx', text: 'one\r\n2\r\n', base: 'h1' })
    expect(screen.queryByRole('textbox', { name: 'Text of app/page.tsx' })).not.toBeInTheDocument()
  })

  /** Saves an edit, and opens the file again before the answer arrives. */
  async function saveAndReopen() {
    const rail = await setupEditor()
    const answer = holdAnswer<'save'>(rail.workspace.save)
    rail.workspace.files.mockResolvedValue({ ok: true, paths: ['app/page.tsx'] })
    await rail.user.type(rail.editor(), 'mine')
    await rail.click('Save')
    await rail.click('All files')
    await rail.click('app/page.tsx', rail.pane())
    return { ...rail, answer }
  }

  it('only shows the text of a file that is opened again during a save, and then the text on disk', async () => {
    const { user, workspace, click, editor, pane, runAction, answer } = await saveAndReopen()
    expect(screen.getByText(ON_ITS_WAY)).toBeInTheDocument()
    await user.type(editor(), 'late')
    expect(editor()).toHaveValue('one\nmine')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Discard my edits' })).toBeDisabled()

    // Also when the whole pane was closed.
    await click('Close changes and files')
    await click('`app/page.tsx:2`')
    expect(screen.getByText(ON_ITS_WAY)).toBeInTheDocument()
    workspace.read.mockResolvedValue({ ok: true, file: textFile('one\nmine', 'h2') })
    await answer.give({ ok: true, hash: 'h2' })
    expect(screen.queryByText(ON_ITS_WAY)).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Text of app/page.tsx' })).not.toBeInTheDocument()
    expect(pane().getByText('mine')).toBeInTheDocument()
    await click('Accept')
    expect(runAction).toHaveBeenCalledOnce()
  })

  it.each(['refuses', 'is gone'])('gives the draft back to a file that is opened again when the host %s', async (reason) => {
    const { user, workspace, click, editor, pane, answer } = await saveAndReopen()
    await click('All files')
    await (reason === 'is gone' ? answer.fail() : answer.give({ ok: false, error: 'It could not be saved.' }))
    await click('app/page.tsx', pane())
    const error = reason === 'is gone' ? 'The host did not answer.' : 'It could not be saved.'
    expect(screen.getByText(error)).toBeInTheDocument()
    expect(screen.queryByText(ON_ITS_WAY)).not.toBeInTheDocument()
    expect(editor()).toHaveValue('one\nmine')
    await user.type(editor(), '!')
    expect(screen.getByText(error)).toBeInTheDocument()
    holdAnswer<'save'>(workspace.save)
    await click('Save')
    expect(workspace.save.mock.lastCall?.[0]).toMatchObject({ text: 'one\nmine!', base: 'h1' })
    expect(screen.queryByText(error)).not.toBeInTheDocument()
  })

  it('does not discard an unsaved text from the run card while its save is on its way', async () => {
    const { user, workspace, click, editor } = await setupEditor()
    const discard = () => screen.getByRole('button', { name: 'Discard unsaved text' })
    await user.type(editor(), 'mine')
    await click('Accept')
    const answer = holdAnswer<'save'>(workspace.save)
    await click('Save')
    expect(discard()).toBeDisabled()
    await user.click(discard())
    expect(editor()).toHaveValue('one\nmine')

    await answer.give({ ok: false, error: 'It could not be saved.' })
    expect(discard()).toBeEnabled()
    await user.click(discard())
    expect(screen.queryByRole('textbox', { name: 'Text of app/page.tsx' })).not.toBeInTheDocument()
    expect(screen.queryByText('It could not be saved.')).not.toBeInTheDocument()
  })

  it('keeps a text that is not saved while another thread is open', async () => {
    const { user, click, editor } = await setupEditor()
    await user.type(editor(), 'mine')
    await click('New thread')
    expect(screen.queryByRole('region', { name: 'Changes and files' })).not.toBeInTheDocument()
    await click(/^Rename it/)
    expect(editor()).toHaveValue('one\nmine')
  })

  it.each(['Save', 'Discard my edits'])('refuses Accept while a text is not saved, until the user chooses %s', async (choice) => {
    const { user, click, editor, runAction, workspace } = await setupEditor()
    const refusal = () => screen.queryByText(/not saved in app\/page\.tsx/)
    await user.type(editor(), 'mine')
    // The text also counts while its pane is closed.
    await click('Close changes and files')
    await click('Accept')
    expect(refusal()).toBeInTheDocument()
    expect(runAction).not.toHaveBeenCalled()

    await click('`app/page.tsx:2`')
    expect(editor()).toHaveValue('one\nmine')
    workspace.read.mockResolvedValue({ ok: true, file: textFile('one\nmine', 'h2') })
    await click(choice)
    await click('Accept')
    expect(runAction).toHaveBeenCalledExactlyOnceWith(RUN, 'accept', undefined)
    expect(refusal()).not.toBeInTheDocument()
  })

  it('lets the user discard a text that is not saved in a file that the agent deleted', async () => {
    const { user, click, editor, runAction, workspace } = await setupEditor()
    await user.type(editor(), 'mine')
    await click('Close changes and files')
    workspace.read.mockResolvedValue({ ok: false, error: 'It does not exist.', missing: true })
    workspace.diff.mockResolvedValue({ ok: true, files: [{ ...PAGE, status: 'deleted' }] })
    await click('Accept')
    expect(screen.getByText(/not saved in app\/page\.tsx/)).toBeInTheDocument()

    await click('Discard unsaved text')
    expect(screen.queryByText(/not saved in/)).not.toBeInTheDocument()
    expect(runAction).not.toHaveBeenCalled()
    await click('Accept')
    expect(runAction).toHaveBeenCalledExactlyOnceWith(RUN, 'accept', undefined)
  })

  it('closes an open editor when its text is discarded after a refused Accept', async () => {
    const { user, click, editor, runAction, pane } = await setupEditor()
    await user.type(editor(), 'mine')
    await click('Accept')
    await click('Discard unsaved text')
    expect(screen.queryByRole('textbox', { name: 'Text of app/page.tsx' })).not.toBeInTheDocument()
    expect(pane().getByText('one')).toBeInTheDocument()
    await click('Edit')
    expect(editor()).toHaveValue('one\n')
    await click('Accept')
    expect(runAction).toHaveBeenCalledOnce()
  })

  it('takes no text while Accept is on its way, and takes it again when that fails', async () => {
    const { user, workspace, click, editor, setBusyRuns } = await setupEditor()
    await click('Accept')
    await setBusyRuns(['run'])
    await user.type(editor(), 'late')
    expect(editor()).toHaveValue('one\n')
    await click('Stop editing')
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled()

    await setBusyRuns([])
    await click('Edit')
    await user.type(editor(), 'more')
    await click('Save')
    expect(workspace.save.mock.lastCall?.[0]).toMatchObject({ text: 'one\nmore' })
  })

  it('accepts while the editor is open without a change', async () => {
    const { click, runAction } = await setupEditor()
    await click('Accept')
    expect(runAction).toHaveBeenCalledOnce()
  })
})

describe('a file that the user and the agent both changed', () => {
  const versions = () => within(screen.getByRole('region', { name: 'Two versions of app/page.tsx' }))

  it('shows both texts when the agent writes during an edit, and keeps the one that the user chooses', async () => {
    const { user, workspace, id, emit, send, click, editor } = await setupEditor()
    await user.type(editor(), 'mine')
    await send('Go on')
    workspace.read.mockResolvedValue({ ok: true, file: textFile('agent\n', 'h2') })
    emit(id, { type: 'tool', callId: 'c', name: 'Edit', target: 'app/page.tsx' })
    emit(id, { type: 'tool.ended', callId: 'c', status: 'completed' })
    await act(async () => undefined)
    expect(versions().getByRole('textbox', { name: 'Your text' })).toHaveValue('one\nmine')
    expect(versions().getByRole('textbox', { name: 'Text of the agent' })).toHaveValue('agent\n')
    expect(workspace.save).not.toHaveBeenCalled()

    workspace.read.mockResolvedValue({ ok: true, file: textFile('one\nmine', 'h3') })
    await click('Keep my text', versions())
    expect(workspace.resolve).toHaveBeenCalledWith({
      runId: 'run',
      path: 'app/page.tsx',
      keep: 'mine',
      text: 'one\nmine',
      hash: 'h2'
    })
    expect(screen.queryByRole('region', { name: /^Two versions/ })).not.toBeInTheDocument()
  })

  /** Changes the text in the choice, keeps it, and opens the file again before the answer arrives. */
  async function keepAndReopen(inChoice: string, merged: string) {
    const rail = await setupEditor()
    const { user, workspace, id, emit, send, click, editor, pane } = rail
    await user.type(editor(), 'mine')
    await send('Go on')
    workspace.read.mockResolvedValue({ ok: true, file: textFile('agent\n', 'h2') })
    emit(id, { type: 'session.ended', reason: 'completed' })
    await waitFor(() => expect(versions().getByRole('textbox', { name: 'Your text' })).toHaveValue('one\nmine'))
    await user.type(versions().getByRole('textbox', { name: 'Your text' }), inChoice)
    const answer = holdAnswer<'resolve'>(workspace.resolve)
    workspace.files.mockResolvedValue({ ok: true, paths: ['app/page.tsx'] })
    // The new view has not read the file yet, so it shows the editor.
    const read = holdAnswer<'read'>(workspace.read)
    await click('Keep my text', versions())
    await click('All files')
    await click('app/page.tsx', pane())
    expect(screen.getByText(ON_ITS_WAY)).toBeInTheDocument()
    await user.type(editor(), 'late')
    expect(editor()).toHaveValue(merged)
    return { ...rail, answer, read }
  }

  it.each([
    ['another text', '!', 'one\nmine!', 'h3'],
    ['the original text', '{Backspace>4/}', 'one\n', 'h1']
  ])('only shows the text of a file that is opened again during the choice, and then the text on disk: %s', async (_name, keys, kept, hash) => {
    const { workspace, click, pane, runAction, answer, read } = await keepAndReopen(keys, kept)
    expect(workspace.resolve.mock.lastCall?.[0]).toMatchObject({ keep: 'mine', text: kept, hash: 'h2' })
    const saved = { ok: true, file: textFile(kept, hash) } as const
    workspace.read.mockResolvedValue(saved)
    await answer.give({ ok: true })
    await read.give(saved)
    expect(screen.queryByText(ON_ITS_WAY)).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /^Two versions/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Text of app/page.tsx' })).not.toBeInTheDocument()
    expect(pane().getByText('one')).toBeInTheDocument()
    expect(pane().queryAllByText(/^mine/).map((line) => line.textContent)).toEqual(kept.split('\n').slice(1).filter(Boolean))
    await click('Accept')
    expect(runAction).toHaveBeenCalledOnce()
  })

  it.each([
    ['another text', '!', 'one\nmine!'],
    ['the original text', '{Backspace>4/}', 'one\n']
  ])('gives the merged text back to a file that is opened again when the choice fails: %s', async (_name, keys, merged) => {
    const { user, workspace, click, pane, answer, read } = await keepAndReopen(keys, merged)
    const agent = { ok: true, file: textFile('agent\n', 'h2') } as const
    workspace.read.mockResolvedValue(agent)
    await read.give(agent)
    const mine = () => versions().getByRole('textbox', { name: 'Your text' })
    expect(versions().getByText(ON_ITS_WAY)).toBeInTheDocument()
    await user.type(mine(), 'late')
    expect(mine()).toHaveValue(merged)

    await click('All files')
    await answer.fail()
    await click('app/page.tsx', pane())
    expect(versions().getByText('The host did not answer.')).toBeInTheDocument()
    expect(screen.queryByText(ON_ITS_WAY)).not.toBeInTheDocument()
    await user.type(mine(), ' more')
    expect(mine()).toHaveValue(`${merged} more`)
  })

  it('stays open while the user types through the text of the agent', async () => {
    const { user, workspace, id, emit, send, click, editor } = await setupEditor()
    await user.type(editor(), 'mine')
    await send('Go on')
    workspace.read.mockResolvedValue({ ok: true, file: textFile('agent\n', 'h2') })
    emit(id, { type: 'session.ended', reason: 'completed' })
    await screen.findByRole('region', { name: /^Two versions/ })
    const mine = versions().getByRole('textbox', { name: 'Your text' })
    await user.clear(mine)
    await user.type(mine, 'agent{Enter}')
    expect(mine).toHaveValue('agent\n')
    // Goes on in the focused text area, which must still be the same one.
    await user.keyboard('mine')
    expect(versions().getByRole('textbox', { name: 'Your text' })).toBe(mine)
    expect(mine).toHaveValue('agent\nmine')
    await click('Keep my text', versions())
    expect(workspace.resolve.mock.lastCall?.[0]).toMatchObject({ keep: 'mine', text: 'agent\nmine', hash: 'h2' })
  })

  it('says that the file changed again when a choice comes too late, and keeps the merged text', async () => {
    const { workspace, click, pane, answer, read } = await keepAndReopen('!', 'one\nmine!')
    await click('All files')
    const newer = { ok: true, file: textFile('newer\n', 'h3') } as const
    workspace.read.mockResolvedValue(newer)
    await read.give(newer)
    await answer.give({ ok: false, conflict: { path: 'app/page.tsx', mine: 'one\nmine!', agent: 'newer\n', hash: 'h3' } })
    await click('app/page.tsx', pane())
    expect(versions().getByText(/^The file changed again/)).toBeInTheDocument()
    expect(versions().getByRole('textbox', { name: 'Your text' })).toHaveValue('one\nmine!')
    expect(versions().getByRole('textbox', { name: 'Text of the agent' })).toHaveValue('newer\n')
  })

  it('keeps the error of one lost edit when the choice about another one works', async () => {
    const { workspace, click } = await setup()
    const lost = (path: string) => ({ path, mine: 'mine\n', agent: 'agent\n', hash: 'h2' })
    const panel = (path: string) => within(screen.getByRole('region', { name: `Two versions of ${path}` }))
    workspace.conflicts.mockResolvedValue({ ok: true, conflicts: [lost('a.ts'), lost('b.ts')] })
    await click('Open changes')
    const first = holdAnswer<'resolve'>(workspace.resolve)
    await click('Keep my text', panel('a.ts'))
    const second = holdAnswer<'resolve'>(workspace.resolve)
    await click('Keep my text', panel('b.ts'))
    await first.give({ ok: false, error: 'Your text cannot be saved there.' })
    workspace.conflicts.mockResolvedValue({ ok: true, conflicts: [lost('a.ts')] })
    await second.give({ ok: true })
    expect(screen.queryByRole('region', { name: 'Two versions of b.ts' })).not.toBeInTheDocument()
    expect(panel('a.ts').getByText('Your text cannot be saved there.')).toBeInTheDocument()

    holdAnswer<'resolve'>(workspace.resolve)
    await click('Keep the text of the agent', panel('a.ts'))
    expect(screen.queryByText('Your text cannot be saved there.')).not.toBeInTheDocument()
  })

  it('shows the error of a failed choice about a lost edit only in its panel, and only while that is open', async () => {
    const { workspace, click, runAction } = await setup()
    const failure = 'The file could not be saved.'
    const conflict = { path: 'app/page.tsx', mine: 'a\r\nb\r\n', agent: 'agent\n', hash: 'h2' }
    workspace.read.mockResolvedValue({ ok: true, file: textFile('agent\n', 'h2') })
    workspace.conflicts.mockResolvedValue({ ok: true, conflicts: [conflict] })
    workspace.resolve.mockResolvedValue({ ok: false, error: failure })
    await click('`app/page.tsx:2`')
    await click('Keep my text', versions())
    expect(workspace.resolve.mock.lastCall?.[0]).toMatchObject({ text: 'a\r\nb\r\n' })
    // The file is open too, and must not show it.
    expect(screen.getAllByText(failure)).toHaveLength(1)
    expect(versions().getByText(failure)).toBeInTheDocument()
    expect(versions().getByRole('button', { name: 'Keep my text' })).toBeEnabled()

    // The lost edit goes away on its own.
    workspace.conflicts.mockResolvedValue({ ok: true, conflicts: [] })
    await click('Close changes and files')
    await click('`app/page.tsx:2`')
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeEnabled()
    expect(screen.queryByText(failure)).not.toBeInTheDocument()
    await click('Accept')
    expect(runAction).toHaveBeenCalledOnce()
  })

  it('says in the panel of a lost edit that the file changed again, and shows the new text of the agent', async () => {
    const { workspace, click } = await setup()
    const conflict = { path: 'app/page.tsx', mine: 'mine\n', agent: 'agent\n', hash: 'h2' }
    const newer = { ...conflict, agent: 'newer\n', hash: 'h3' }
    workspace.conflicts.mockResolvedValue({ ok: true, conflicts: [conflict] })
    await click('Open changes')
    workspace.conflicts.mockResolvedValue({ ok: true, conflicts: [newer] })
    workspace.resolve.mockResolvedValue({ ok: false, conflict: newer })
    await click('Keep my text', versions())
    expect(versions().getByText(/^The file changed again/)).toBeInTheDocument()
    await waitFor(() => expect(versions().getByRole('textbox', { name: 'Text of the agent' })).toHaveValue('newer\n'))
    await click('Keep my text', versions())
    expect(workspace.resolve.mock.lastCall?.[0]).toMatchObject({ keep: 'mine', text: 'mine\n', hash: 'h3' })
  })

  it('keeps a newer text in the editor during and after the choice about an earlier save', async () => {
    const { user, workspace, click, editor } = await setupEditor()
    await user.type(editor(), 'newer')
    await click('Close changes and files')
    const conflict = { path: 'app/page.tsx', mine: 'mine\n', agent: 'one\n', hash: 'h1' }
    workspace.conflicts.mockResolvedValue({ ok: true, conflicts: [conflict] })
    await click('`app/page.tsx:2`')
    const answer = holdAnswer<'resolve'>(workspace.resolve)
    await click('Keep my text', versions())
    await user.type(editor(), '!')
    expect(editor()).toHaveValue('one\nnewer!')

    workspace.conflicts.mockResolvedValue({ ok: true, conflicts: [] })
    workspace.read.mockResolvedValue({ ok: true, file: textFile('mine\n', 'h2') })
    await answer.give({ ok: true })
    expect(versions().getByRole('textbox', { name: 'Your text' })).toHaveValue('one\nnewer!')
    expect(versions().getByRole('textbox', { name: 'Text of the agent' })).toHaveValue('mine\n')
  })

  it('shows both texts when a save is refused, also when the agent deleted the file', async () => {
    const { user, workspace, click, editor } = await setupEditor()
    await user.type(editor(), 'mine')
    workspace.save.mockResolvedValue({
      ok: false,
      conflict: { path: 'app/page.tsx', mine: 'one\nmine', agent: null, hash: null }
    })
    workspace.read.mockResolvedValue({ ok: false, error: 'It does not exist.', missing: true })
    await click('Save')
    expect(versions().getByRole('alert')).toHaveTextContent('the agent deleted it')
    await click('Leave it deleted', versions())
    expect(workspace.resolve.mock.lastCall?.[0]).toMatchObject({ keep: 'agent', hash: null })
  })

  it('takes the new text of the agent while the user has not typed anything', async () => {
    const { workspace, id, emit, send, editor } = await setupEditor()
    await send('Go on')
    workspace.read.mockResolvedValue({ ok: true, file: textFile('agent\n', 'h2') })
    emit(id, { type: 'session.ended', reason: 'completed' })
    await waitFor(() => expect(editor()).toHaveValue('agent\n'))
  })

  it('follows the agent without a question when both wrote the same text', async () => {
    const { user, workspace, id, emit, send, click, editor, runAction } = await setupEditor()
    await user.type(editor(), 'mine')
    await send('Go on')
    workspace.read.mockResolvedValue({ ok: true, file: textFile('one\nmine', 'h2') })
    emit(id, { type: 'session.ended', reason: 'completed' })
    expect(await screen.findByRole('button', { name: 'Stop editing' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /^Two versions/ })).not.toBeInTheDocument()
    expect(editor()).toHaveValue('one\nmine')
    await click('Accept')
    expect(runAction).toHaveBeenCalledOnce()
  })

  it('stops the edit when the new text of the agent can only be read', async () => {
    const { workspace, id, emit, send } = await setupEditor()
    await send('Go on')
    const file = textFile('a\r\nb\n', 'h2', { editable: false, note: 'Mixed line ends.' })
    workspace.read.mockResolvedValue({ ok: true, file })
    emit(id, { type: 'session.ended', reason: 'completed' })
    expect(await screen.findByText('Mixed line ends.')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Text of app/page.tsx' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
  })

  it('never shows the old editor next to a new text that can only be read', async () => {
    const { workspace, id, emit, send } = await setupEditor()
    await send('Go on')
    const file = textFile('a\r\nb\n', 'h2', { editable: false, note: 'Mixed line ends.' })
    workspace.read.mockResolvedValue({ ok: true, file })
    const editors: boolean[] = []
    const observer = new MutationObserver(() => {
      if (screen.queryByText('Mixed line ends.')) {
        editors.push(screen.queryByRole('textbox', { name: 'Text of app/page.tsx' }) !== null)
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    emit(id, { type: 'session.ended', reason: 'completed' })
    await screen.findByText('Mixed line ends.')
    await act(async () => undefined)
    observer.disconnect()
    expect(editors).not.toHaveLength(0)
    expect(editors).not.toContain(true)
  })

  const BINARY = textFile('', 'h2', { kind: 'binary', text: undefined, editable: false, note: 'This is a binary file.' })

  it('stops the edit when the new content of the agent is not text', async () => {
    const { workspace, id, emit, send } = await setupEditor()
    await send('Go on')
    workspace.read.mockResolvedValue({ ok: true, file: BINARY })
    emit(id, { type: 'session.ended', reason: 'completed' })
    expect(await screen.findByText('This is a binary file.')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Text of app/page.tsx' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /^Two versions/ })).not.toBeInTheDocument()
  })

  it.each([
    ['Keep my text', 'mine', textFile('one\nmine', 'h3')],
    ['Keep the text of the agent', 'agent', BINARY]
  ])('asks when the new content of the agent is not text: %s', async (choice, keep, after) => {
    const { user, workspace, id, emit, send, click, editor } = await setupEditor()
    await user.type(editor(), 'mine')
    await send('Go on')
    workspace.read.mockResolvedValue({ ok: true, file: BINARY })
    emit(id, { type: 'session.ended', reason: 'completed' })
    expect(await screen.findByText(/The new content of the agent is not text/)).toBeInTheDocument()
    expect(versions().getByRole('textbox', { name: 'Your text' })).toHaveValue('one\nmine')
    expect(versions().queryByRole('textbox', { name: 'Text of the agent' })).not.toBeInTheDocument()

    workspace.read.mockResolvedValue({ ok: true, file: after })
    await click(choice, versions())
    expect(workspace.resolve).toHaveBeenCalledExactlyOnceWith({
      runId: 'run',
      path: 'app/page.tsx',
      keep,
      text: 'one\nmine',
      hash: 'h2'
    })
    expect(screen.queryByRole('region', { name: /^Two versions/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Text of app/page.tsx' })).not.toBeInTheDocument()
  })

  it('asks about a saved text that the agent wrote over, which can only be read there', async () => {
    const { workspace, user, click, runAction } = await setup()
    const conflict = { path: 'app/page.tsx', mine: 'mine\n', agent: 'agent\n', hash: 'h2' }
    workspace.conflicts.mockResolvedValue({ ok: true, conflicts: [conflict] })
    await click('Open changes')
    expect(versions().getByRole('alert')).toHaveTextContent(
      'Your choice removes the other text. To mix them, first copy what you need from it, then keep one and edit the file.'
    )
    // Read-only and not disabled, so both texts can be selected and copied.
    for (const name of ['Your text', 'Text of the agent']) {
      expect(versions().getByRole('textbox', { name })).toBeEnabled()
      expect(versions().getByRole('textbox', { name })).toHaveAttribute('readonly')
    }
    await user.type(versions().getByRole('textbox', { name: 'Your text' }), 'both')
    expect(versions().getByRole('textbox', { name: 'Your text' })).toHaveValue('mine\n')
    workspace.conflicts.mockResolvedValue({ ok: true, conflicts: [] })
    await click('Keep my text', versions())
    expect(workspace.resolve.mock.lastCall?.[0]).toMatchObject({ keep: 'mine', text: 'mine\n', hash: 'h2' })
    await waitFor(() => expect(screen.queryByRole('region', { name: /^Two versions/ })).not.toBeInTheDocument())
    await click('Accept')
    expect(runAction).toHaveBeenCalledOnce()
  })

  it('keeps both buttons disabled after a choice that worked until the list is read again', async () => {
    const { workspace, click, id, emit, send } = await setup()
    const conflict = { path: 'app/page.tsx', mine: 'mine\n', agent: 'agent\n', hash: 'h2' }
    const buttons = () =>
      ['Keep my text', 'Keep the text of the agent'].map((name) => versions().getByRole('button', { name }))
    const expectDisabled = () => buttons().forEach((button) => expect(button).toBeDisabled())
    workspace.conflicts.mockResolvedValue({ ok: true, conflicts: [conflict] })
    await click('Open changes')
    await send('Go on')
    // This list is asked for before the choice, so it does not count.
    const asked = workspace.conflicts.mock.calls.length
    const early = holdAnswer<'conflicts'>(workspace.conflicts)
    emit(id, { type: 'session.ended', reason: 'completed' })
    await waitFor(() => expect(workspace.conflicts.mock.calls.length).toBeGreaterThan(asked))
    const answer = holdAnswer<'resolve'>(workspace.resolve)
    await click('Keep my text', versions())
    expectDisabled()
    await answer.give({ ok: true })
    expectDisabled()
    const late = holdAnswer<'conflicts'>(workspace.conflicts)
    await early.give({ ok: true, conflicts: [conflict] })
    expectDisabled()

    // The agent wrote over the file again, so there is a new choice.
    await late.give({ ok: true, conflicts: [{ ...conflict, agent: 'newer\n', hash: 'h3' }] })
    expect(versions().getByRole('textbox', { name: 'Text of the agent' })).toHaveValue('newer\n')
    buttons().forEach((button) => expect(button).toBeEnabled())
  })
})

describe('Edit from here', () => {
  const editFrom = async ({ user }: Awaited<ReturnType<typeof setup>>, nth: number) =>
    user.click(within(log()).getAllByRole('button', { name: 'Edit from here' })[nth]!)
  const revert = () => screen.getByRole('checkbox', { name: /^Also put the files back/ })

  it('goes back to before a message, with the files when the user wants that', async () => {
    const rail = await setup(['Rename it', 'Add a note'])
    const { api, user, id, click, send } = rail
    api.rewind.mockResolvedValue({ ok: true, note: 'The next message starts a new session.' })
    await editFrom(rail, 1)
    expect(screen.getByText(/Newer files are deleted, even if a rule added to \.gitignore/)).toBeInTheDocument()
    await user.click(revert())
    await click('Go back')
    expect(api.rewind).toHaveBeenCalledWith({
      chatId: id,
      root: '/tmp/one',
      checkpointId: SECOND,
      runId: 'run',
      threadRunId: 'run',
      history: [
        { from: 'user', text: 'Rename it' },
        { from: 'agent', text: 'Did 1, see `app/page.tsx:2`.' }
      ],
      keptCheckpoints: [FIRST],
      revertFiles: true
    })
    expect(lines()).toEqual(['Rename it', 'Did 1, see `app/page.tsx:2`.', 'The next message starts a new session.'])
    expect(screen.getByLabelText('Message')).toHaveValue('Add a note')
    await send(' and a title')
    expect(api.send.mock.lastCall?.[0]).toMatchObject({ prompt: 'Add a note and a title', runId: 'run' })
  })

  /** Goes back with the files, which then have another content. */
  async function putFilesBack(rail: Awaited<ReturnType<typeof setupEditor>>, after: WorkspaceResult<'read'>) {
    rail.api.rewind.mockImplementation(async () => {
      rail.workspace.read.mockResolvedValue(after)
      return { ok: true, note: null }
    })
    await editFrom(rail, 0)
    await rail.user.click(revert())
    await rail.click('Go back')
  }

  it.each<[string, WorkspaceResult<'read'>, string]>([
    ['changed', { ok: true, file: textFile('before\n', 'h0') }, 'before'],
    ['deleted', { ok: false, error: 'It does not exist.', missing: true }, 'It does not exist.']
  ])('drops a draft without a change when the file is %s', async (_name, after, shown) => {
    await putFilesBack(await setupEditor(), after)
    expect(await screen.findByText(shown)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Text of app/page.tsx' })).not.toBeInTheDocument()
  })

  it('shows both texts when the files go back under a draft with a change', async () => {
    const rail = await setupEditor()
    await rail.user.type(rail.editor(), 'mine')
    await putFilesBack(rail, { ok: true, file: textFile('before\n', 'h0') })
    const versions = within(await screen.findByRole('region', { name: 'Two versions of app/page.tsx' }))
    expect(versions.getByRole('textbox', { name: 'Your text' })).toHaveValue('one\nmine')
    expect(versions.getByRole('textbox', { name: 'Text of the agent' })).toHaveValue('before\n')
  })

  it('keeps the files unless asked, and changes nothing when the host refuses', async () => {
    const rail = await setup()
    rail.api.rewind.mockResolvedValue({ ok: false, error: 'The agent still works.' })
    await editFrom(rail, 0)
    await rail.click('Go back')
    expect(rail.api.rewind.mock.lastCall?.[0]).toMatchObject({ revertFiles: false, history: [] })
    expect(lines()).toEqual(['Rename it', 'Did 1, see `app/page.tsx:2`.', 'The agent still works.'])
    expect(screen.getByLabelText('Message')).toHaveValue('')
  })

  it('starts with the files ticked while an earlier try is unfinished', async () => {
    const rail = await setup(['Rename it'], [{ ...RUN, restoreUnfinished: true }])
    await editFrom(rail, 0)
    expect(revert()).toBeChecked()
    // The host refuses to go back without the files, so the user cannot choose that.
    expect(revert()).toBeDisabled()
    await rail.user.click(revert())
    expect(revert()).toBeChecked()
    await rail.click('Go back')
    expect(rail.api.rewind.mock.lastCall?.[0]).toMatchObject({ revertFiles: true })
  })

  it('says that ignored files change too when the run works in a plain copy', async () => {
    const rail = await setup(['Rename it'], [{ ...RUN, isolation: 'copy' }])
    await editFrom(rail, 0)
    expect(screen.getByText(/ignored files such as \.env\.local are put back too/)).toBeInTheDocument()
    expect(screen.getByText(/Tool folders such as node_modules stay as they are/)).toBeInTheDocument()
  })

  it('says which files stay as they are', async () => {
    await editFrom(await setup(), 0)
    const text = screen.getByText(/Tool folders such as node_modules stay as they are/)
    expect(text).toHaveTextContent('Files that the earlier rules ignore stay as they are.')
    expect(text).toHaveTextContent(/Carbonide changes only the isolated copy, not the open project\.$/)
  })

  it('cannot put files back once the run was accepted', async () => {
    const rail = await setup(['Rename it'], [{ ...RUN, settled: 'accepted' }])
    await editFrom(rail, 0)
    expect(revert()).toBeDisabled()
    expect(within(log()).queryByRole('button', { name: 'View changes' })).not.toBeInTheDocument()
  })

  it('gives the comments of the message back, also after a restart', async () => {
    const store = memoryStore()
    const first = await setup(['Rename it'], [RUN], store)
    await first.click('Open changes')
    await first.click('Comment on notes.md', first.file('notes.md'))
    await first.user.type(screen.getByRole('textbox', { name: 'Comment on notes.md' }), 'Not needed')
    await first.click('Add comment')
    const id = await first.send('Again')
    first.emit(id, { type: 'session.ended', reason: 'completed' })
    first.close()

    const rail = await setup([], [RUN], memoryStore(store.saved))
    await editFrom(rail, 1)
    await rail.click('Go back')
    expect(screen.getByLabelText('Message')).toHaveValue('Again')
    expect(screen.getByText('Comment: notes.md')).toBeInTheDocument()
  })
})
