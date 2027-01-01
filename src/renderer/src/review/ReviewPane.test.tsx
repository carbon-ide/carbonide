import { screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DiffFile } from '../../../shared/diff'
import type { AgentRunSnapshot } from '../../../shared/ipc'
import type { FileKind, WorkspaceFile } from '../../../shared/workspace'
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

const textFile = (text: string, fields: Partial<WorkspaceFile> = {}): WorkspaceFile => ({
  path: 'app/page.tsx',
  kind: 'text',
  text,
  note: null,
  ...fields
})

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

  it('starts with the later files closed when there are many changes', async () => {
    const { workspace, user, click, id, emit, send, pick } = await setup()
    workspace.history.mockResolvedValue({ ok: true, git: true, commits: [], bases: [], base: null })
    await send('Go on')
    const patch = (name: string): string =>
      `@@ -0,0 +1,2499 @@\n${Array.from({ length: 2499 }, (_, index) => `+${name} ${index + 1}\n`).join('')}`
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    // Each file draws 1000 rows at first, so five of them fit.
    const files = names.map((name) => ({ ...NOTES, path: `${name}.txt`, patch: patch(name) }))
    workspace.diff.mockResolvedValue({ ok: true, files })
    await click('Open changes')
    // By attribute, and by text only among the names or notes, because a search through thousands of lines is slow.
    const heads = () => [...document.querySelectorAll('.diff__file-head [aria-expanded]')]
    const name = (path: string) => screen.getByText(path, { selector: '.diff__path' })
    const note = (text: RegExp) => screen.getByText(text, { selector: 'p' })
    const openFiles = () =>
      heads()
        .filter((head) => head.getAttribute('aria-expanded') === 'true')
        .map((head) => head.querySelector('.diff__path')?.textContent)
    const firstFive = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']
    expect(openFiles()).toEqual(firstFive)
    expect(document.querySelectorAll('.diff__cell')).toHaveLength(5 * 999)
    expect(note(/only 5 of 7 files start open/)).toBeInTheDocument()

    // The agent adds a file that comes first. The files that are open stay open.
    workspace.diff.mockResolvedValue({ ok: true, files: [{ ...NOTES, path: '0.txt', patch: patch('0') }, ...files] })
    emit(id, { type: 'session.ended', reason: 'completed' })
    // Each failed try of `findByText` would print all lines.
    await waitFor(() => expect(heads()).toHaveLength(8))
    expect(name('0.txt')).toBeInTheDocument()
    expect(openFiles()).toEqual(firstFive)
    expect(note(/only 5 of 8 files start open/)).toBeInTheDocument()
    await user.click(name('g.txt'))
    expect(heads().at(-1)).toHaveAttribute('aria-expanded', 'true')
    await user.click(name('g.txt'))

    // Another comparison starts again.
    await pick('Changes', 'Uncommitted changes')
    expect(openFiles()).toEqual(['0.txt', ...firstFive.slice(0, 4)])
  })

  it('decides again which files start open when the user shows or hides whitespace', async () => {
    const { workspace, user, click } = await setup()
    const patch = `@@ -0,0 +1,1200 @@\n${'+x\n'.repeat(1200)}`
    const files = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ ...NOTES, path: `${name}.txt` }))
    workspace.diff.mockImplementation(async ({ hideWhitespace }) => ({
      ok: true,
      files: hideWhitespace ? files.map((file) => ({ ...file, patch })) : files
    }))
    await click('Open changes')
    // By attribute, because a search by role takes many seconds among thousands of line buttons.
    const open = () => document.querySelectorAll('.diff__file-head [aria-expanded="true"]')
    expect(open()).toHaveLength(6)
    await user.click(screen.getByLabelText('Hide whitespace'))
    expect(open()).toHaveLength(5)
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

  it('cannot be written about a run that the agent of the thread does not work in', async () => {
    // No thread has this run any more, so the sidebar shows it.
    const { user, workspace, click, file, pane } = await setup(['Rename it'], [RUN, { ...RUN, id: 'lost', cwd: '/runs/lost' }])
    workspace.history.mockResolvedValue({ ok: true, git: true, commits: [], bases: ['main'], base: 'main' })
    workspace.read.mockResolvedValue({ ok: true, file: textFile('one\ntwo\n') })
    const [lost, own] = screen.getAllByRole('button', { name: 'Open changes' })
    const comments = () => pane().queryAllByRole('button', { name: /^Comment/ })
    await user.click(own!)
    expect(workspace.diff.mock.lastCall?.[0].runId).toBe('run')
    expect(comments()).not.toHaveLength(0)

    await user.click(lost!)
    await pane().findByRole('region', { name: 'Changes in app/page.tsx' })
    expect(workspace.diff.mock.lastCall?.[0].runId).toBe('lost')
    expect(file('app/page.tsx').getByText('return <New />')).toBeInTheDocument()
    expect(comments()).toHaveLength(0)
    await click('Open app/page.tsx', file('app/page.tsx'))
    expect(pane().getByText('two')).toBeInTheDocument()
    expect(comments()).toHaveLength(0)
  })

  it('can be about a line of a file', async () => {
    const { api, user, workspace, click } = await setup()
    workspace.read.mockResolvedValue({ ok: true, file: textFile('one\ntwo\n') })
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

  it.each(['the changes', 'a file'])('stay about the line that the user chose while the agent edits %s', async (view) => {
    const { api, user, workspace, id, emit, send, click, pane } = await setup()
    const show = (...rows: string[]) => {
      const patch = `@@ -0,0 +1,${rows.length} @@\n${rows.map((row) => `+${row}\n`).join('')}`
      workspace.diff.mockResolvedValue({ ok: true, files: [{ ...PAGE, status: 'added', patch }] })
      workspace.read.mockResolvedValue({ ok: true, file: textFile(rows.map((row) => `${row}\n`).join('')) })
    }
    await send('Go on')
    show('const a = 1', 'const total = 2')
    await click(view === 'a file' ? '`app/page.tsx:2`' : 'Open changes')
    await click('Comment on line 2 of app/page.tsx', pane())
    const input = () => pane().getByRole('textbox', { name: 'Comment on line 2 of app/page.tsx' })
    await user.type(input(), 'Use ')

    show('import x', 'const a = 1', 'const total = 2')
    emit(id, { type: 'session.ended', reason: 'completed' })
    // The tab that is not open has the line too.
    await pane().findAllByText('import x')
    expect(input()).toHaveValue('Use ')
    expect(input().closest('form')).toHaveTextContent('const total = 2')
    await user.keyboard('reduce')
    await click('Add comment')
    await click('Send')
    expect(api.send.mock.lastCall?.[0].prompt).toBe(
      'Review comments:\n\n`app/page.tsx`, line 2:\n> const total = 2\nUse reduce'
    )
  })
})

it.each(['the changes', 'a file'])('a comment on %s takes the focus only when the user opens it', async (view) => {
  const { user, workspace, id, emit, send, click, pane } = await setup()
  const show = (...rows: string[]) => {
    const patch = `@@ -0,0 +1,${rows.length} @@\n${rows.map((row) => `+${row}\n`).join('')}`
    workspace.diff.mockResolvedValue({ ok: true, files: [{ ...PAGE, status: 'added', patch }] })
    workspace.read.mockResolvedValue({ ok: true, file: textFile(rows.map((row) => `${row}\n`).join('')) })
  }
  await send('Go on')
  show('one', 'two')
  await click(view === 'a file' ? '`app/page.tsx:2`' : 'Open changes')
  await click('Comment on line 1 of app/page.tsx', pane())
  expect(pane().getByRole('textbox', { name: /^Comment on line 1/ })).toHaveFocus()
  // Another line, while the first form still has the focus.
  await click('Comment on line 2 of app/page.tsx', pane())
  const input = () => pane().getByRole('textbox', { name: /^Comment on line 2/ })
  expect(input()).toHaveFocus()
  await user.type(input(), 'Why')

  const message = screen.getByLabelText('Message')
  await user.click(message)
  await user.keyboard('Also ')
  show('new', 'one', 'two')
  emit(id, { type: 'session.ended', reason: 'completed' })
  await pane().findAllByText('new')
  // The form has moved, because line 2 has another text now.
  expect(input().closest('form')).toHaveTextContent('two')
  expect(message).toHaveFocus()
  await user.keyboard('this')
  expect(message).toHaveValue('Also this')
  expect(input()).toHaveValue('Why')
})

describe('the files of a run', () => {
  it('opens from a link of the agent, from the changes and from the file list', async () => {
    const { user, workspace, click, file, pane } = await setup()
    workspace.files.mockResolvedValue({ ok: true, paths: ['app/layout.tsx', 'app/page.tsx'] })
    workspace.read.mockImplementation(async ({ path }) => ({ ok: true, file: textFile(`text of ${path}\nb\n`, { path }) }))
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

  it('says that a file can be missing from a list that was cut', async () => {
    const { user, workspace, click, pane } = await setup([], [])
    workspace.files.mockResolvedValue({ ok: true, paths: ['app/page.tsx'], cut: true })
    await click('Open changes and files')
    await user.type(pane().getByLabelText('Find a file'), 'zebra')
    expect(pane().getByText('No files.')).toBeInTheDocument()
    expect(pane().getByText(/too many files, so only 1 of them/)).toBeInTheDocument()
  })

  it('can only be read, and shows the new text after the agent changed the file', async () => {
    const { workspace, id, emit, send, click, pane } = await setup()
    workspace.read.mockResolvedValue({ ok: true, file: textFile('one\n') })
    await click('`app/page.tsx:2`')
    expect(pane().getByText('one')).toBeInTheDocument()
    expect(pane().queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(pane().queryByRole('textbox')).not.toBeInTheDocument()

    await send('Go on')
    workspace.read.mockResolvedValue({ ok: true, file: textFile('two\n') })
    emit(id, { type: 'session.ended', reason: 'completed' })
    expect(await pane().findByText('two')).toBeInTheDocument()
    expect(pane().queryByText('one')).not.toBeInTheDocument()
  })

  it('draws only the lines around the wanted one of a long file, and more when asked', async () => {
    const { user, workspace, id, emit, send, click, pane } = await setup()
    await send('Where?')
    emit(id, { type: 'text', text: 'See `app/long.txt:5000`.' })
    const text = Array.from({ length: 9000 }, (_, index) => `row ${index + 1}\n`).join('')
    workspace.read.mockResolvedValue({ ok: true, file: textFile(text, { path: 'app/long.txt' }) })
    await click('`app/long.txt:5000`')
    const body = pane().getByText('row 5000').closest('.diff__body')!
    const rows = () => [...body.querySelectorAll('.diff__text')].map((row) => row.textContent)
    const ends = () => [rows()[0], rows().at(-1), rows().length]
    expect(pane().getByText('row 5000').closest('.is-current')).not.toBeNull()
    expect(ends()).toEqual(['row 4001', 'row 6000', 2000])
    // By text, because a search by role takes many seconds among thousands of line buttons.
    await user.click(pane().getByText('Show 2000 more lines'))
    expect(ends()).toEqual(['row 4001', 'row 8000', 4000])
    expect(pane().getByText('Show 1000 more lines')).toBeInTheDocument()
    await user.click(pane().getByText('Show 2000 earlier lines'))
    expect(ends()).toEqual(['row 2001', 'row 8000', 6000])
  })

  it('shows the end of a file that got shorter than the part on screen', async () => {
    const { workspace, id, emit, send, click, pane } = await setup()
    await send('Where?')
    emit(id, { type: 'text', text: 'See `app/long.txt:5000`.' })
    const show = (count: number) => {
      const text = Array.from({ length: count }, (_, index) => `row ${index + 1}\n`).join('')
      workspace.read.mockResolvedValue({ ok: true, file: textFile(text, { path: 'app/long.txt' }) })
    }
    show(9000)
    await click('`app/long.txt:5000`')
    const body = pane().getByText('row 5000').closest('.diff__body')!
    show(3000)
    emit(id, { type: 'session.ended', reason: 'completed' })
    await pane().findByText('row 3000')
    const rows = [...body.querySelectorAll('.diff__text')].map((row) => row.textContent)
    expect([rows[0], rows.at(-1), rows.length]).toEqual(['row 1001', 'row 3000', 2000])
  })

  it('opens from the preview of a link without a line, but not for a file outside of the project', async () => {
    const { files, workspace, id, emit, send, click, pane } = await setup()
    await send('Where else?')
    emit(id, { type: 'text', text: 'See `app/layout.tsx` and `/etc/hosts.txt`.' })
    workspace.read.mockImplementation(async ({ path }) => ({ ok: true, file: textFile('a\n', { path }) }))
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
    expect(pane().getByText('a')).toBeInTheDocument()
  })

  it('reads the open project while there is no run', async () => {
    const { workspace, click, pane } = await setup([], [])
    workspace.files.mockResolvedValue({ ok: true, paths: ['app/page.tsx'] })
    workspace.read.mockResolvedValue({ ok: true, file: textFile('one\n', { note: 'Only a part.' }) })
    await click('Open changes and files')
    await click('app/page.tsx', pane())
    expect(workspace.read).toHaveBeenLastCalledWith({ runId: null, path: 'app/page.tsx' })
    expect(pane().getByText('one')).toBeInTheDocument()
    expect(pane().getByText('Only a part.')).toBeInTheDocument()
  })

  it('previews Markdown, JSON, HTML, CSV, PDF and ZIP', async () => {
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:preview'), revokeObjectURL: vi.fn() })
    )
    const { user, workspace, click, pane } = await setup()
    const show = async (kind: FileKind, fields: Partial<WorkspaceFile>) => {
      workspace.read.mockResolvedValue({ ok: true, file: textFile('', { kind, ...fields }) })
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
    const deep = '['.repeat(20_000) + ']'.repeat(20_000)
    await show('json', { text: deep })
    expect(pane().getByText(deep).closest('.diff__cell')).not.toBeNull()

    await show('html', { text: '<script>x</script>' })
    const page = pane().getByTitle('Preview of app/page.tsx')
    expect(page).toHaveAttribute('sandbox', '')
    expect(page).toHaveAttribute('srcdoc', '<script>x</script>')

    await show('csv', { text: 'name,note\nAda,"a, ""b"""\n' })
    expect(pane().getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['Ada', 'a, "b"'])
    expect(pane().queryByText(/columns are shown/)).not.toBeInTheDocument()

    const wide = Array.from({ length: 101 }, (_, index) => `c${index + 1}`).join(',')
    await show('csv', { text: `${wide}\n${wide}\n` })
    expect(pane().getAllByRole('columnheader')).toHaveLength(100)
    expect(pane().getAllByRole('cell')).toHaveLength(100)
    expect(pane().getByText(/Only the first 100 columns are shown/)).toBeInTheDocument()

    await show('pdf', { text: undefined, data: btoa('%PDF') })
    expect(await pane().findByTitle('Preview of app/page.tsx')).toHaveAttribute('src', 'blob:preview')

    await show('zip', { text: undefined, entries: [{ path: 'docs/a.txt', size: 2048 }] })
    expect(pane().getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['docs/a.txt', '2 KB'])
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
    expect(text).toHaveTextContent('Commits and staged edits stay too')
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
