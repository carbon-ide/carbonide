import { act, createEvent, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContextChip } from '../../../shared/threads'
import type { WorkspaceApi, WorkspaceFile } from '../../../shared/workspace'
import { stubFilesApi } from '../chat.fixtures'
import { projectFiles } from '../map/files'
import { smallGraph } from '../map/map.fixtures'
import { FileTab } from './FileTab'

const ROOT = '/work/mini-next'
const PAGE = 'app/page.tsx'
const CODE = ["import { greet } from '../lib/greet'", '', 'export default function Page() {', "  return greet('Ada')", '}'].join('\n')
const PROJECT = projectFiles(smallGraph())
const BRIEFS = {
  root: ROOT,
  hostId: 'host-a',
  settled: true,
  briefs: { 'route:/': { line: 'Home, greets the visitor', status: 'current' } },
  marks: [],
  revision: 1,
  notices: []
} as never

const read = vi.fn<WorkspaceApi['read']>()
const files = stubFilesApi()
const calls = { onVersion: vi.fn(), onOpen: vi.fn(), onShowOnMap: vi.fn(), onAsk: vi.fn<(chip: ContextChip) => void>(), onClose: vi.fn() }
let changed: () => void = () => undefined
const api = {
  files,
  workspace: { read },
  project: {
    onChanged: (listener: () => void) => {
      changed = listener
      return () => undefined
    }
  }
} as unknown as ComponentProps<typeof FileTab>['api']

const answer = (file: Partial<WorkspaceFile>): void =>
  void read.mockImplementation(async ({ path }) => ({ ok: true, file: { path, kind: 'text', note: null, ...file } }))

beforeEach(() => {
  vi.clearAllMocks()
  read.mockReset()
  answer({ text: CODE })
})

const tab = (props: Partial<ComponentProps<typeof FileTab>> = {}): ReactElement => (
  <FileTab api={api} root={ROOT} path={PAGE} visible project={PROJECT} briefs={BRIEFS} {...calls} {...props} />
)
async function open(props: Partial<ComponentProps<typeof FileTab>> = {}) {
  const view = render(tab(props))
  await act(async () => undefined)
  return { user: userEvent.setup(), show: (next: typeof props) => act(async () => view.rerender(tab(next))) }
}
const list = (): HTMLElement => screen.getByRole('listbox')
const line = (number: number): HTMLElement => within(list()).getAllByRole('option')[number - 1]!
const chosen = (): number[] =>
  within(list())
    .getAllByRole('option')
    .filter((option) => option.getAttribute('aria-selected') === 'true')
    .map((option) => Number(option.getAttribute('aria-posinset')))

describe('an open file', () => {
  it('shows the code in the colors of the theme, read only', async () => {
    await open()
    expect(read).toHaveBeenCalledExactlyOnceWith({ runId: null, path: PAGE })
    expect(line(1)).toHaveTextContent("1import { greet } from '../lib/greet'")
    expect(within(line(1)).getByText('import')).toHaveClass('code--keyword')
    expect(within(line(1)).getByText("'../lib/greet'")).toHaveClass('code--string')
    expect(within(line(4)).getByText('greet')).toHaveClass('code--function')
    expect(screen.getByText('Read only')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(within(screen.getByRole('navigation', { name: 'Path of the file' })).getByText('page.tsx')).toHaveAttribute(
      'aria-current',
      'page'
    )
  })

  it('says what the file does and opens the files around it', async () => {
    const { user } = await open()
    const side = within(screen.getByRole('complementary', { name: `About ${PAGE}` }))
    expect(side.getByText('Home, greets the visitor')).toBeInTheDocument()
    const uses = within(side.getByRole('region', { name: 'Uses' }))
    expect(uses.getAllByRole('button').map(({ textContent }) => textContent)).toEqual([
      'greet(name)No brief yet',
      'Button({ label })The one button we use'
    ])
    await user.click(uses.getByRole('button', { name: /greet/ }))
    await user.click(within(side.getByRole('region', { name: 'Wrapped by' })).getByRole('button'))
    expect(calls.onOpen.mock.calls).toEqual([['lib/greet.ts'], ['app/layout.tsx']])
    expect(side.queryByRole('region', { name: 'Used by' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show on map' }))
    expect(calls.onShowOnMap).toHaveBeenCalledExactlyOnceWith(PAGE)
  })

  it('lists who uses the file, and says when it has no brief', async () => {
    const { show } = await open({ path: 'lib/greet.ts', briefs: null })
    expect(screen.queryByText('No brief yet')).not.toBeInTheDocument()
    await show({ path: 'lib/greet.ts' })
    expect(screen.getByText('No brief yet', { selector: 'p' })).toBeInTheDocument()
    const users = within(screen.getByRole('region', { name: 'Used by' })).getAllByRole('button')
    expect(users.map(({ textContent }) => textContent).sort()).toEqual(['/Home, greets the visitor', 'GET /api/helloNo brief yet'])
  })

  it('works for a file that is not on the map', async () => {
    await open({ path: 'package.json' })
    expect(screen.getByText('The map has only code, so it knows nothing about this file.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show on map' })).not.toBeInTheDocument()
  })

  it('says that the file was deleted, also when that happens later', async () => {
    const { user } = await open()
    read.mockResolvedValue({ ok: false, error: 'gone', missing: true })
    await act(async () => changed())
    expect(screen.getByText('This file was deleted')).toBeInTheDocument()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Close tab' }))
    expect(calls.onClose).toHaveBeenCalledExactlyOnceWith(PAGE)
  })

  it('reads nothing until it is on screen, and again when it is shown after a change', async () => {
    const { show } = await open({ visible: false })
    expect(read).not.toHaveBeenCalled()
    await show({ visible: true })
    expect(read).toHaveBeenCalledOnce()
    await show({ visible: false })
    await act(async () => changed())
    expect(read).toHaveBeenCalledOnce()
    await show({ visible: true })
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('shows the version of a run, and lets the user choose the one of the project', async () => {
    const change = { runId: '11111111-aaaa', cwd: '/copies/1' }
    const { user, show } = await open({ changes: [change] })
    expect(read).toHaveBeenLastCalledWith({ runId: change.runId, path: PAGE })
    expect(screen.getByRole('radio', { name: 'Run 11111111' })).toBeChecked()
    await user.click(screen.getByRole('radio', { name: 'Project' }))
    expect(calls.onVersion).toHaveBeenCalledExactlyOnceWith(PAGE, null)
    await show({ changes: [change], wanted: null })
    expect(read).toHaveBeenLastCalledWith({ runId: null, path: PAGE })

    await show({ changes: [{ ...change, deleted: true }] })
    expect(screen.getByText(/^Run 11111111 deleted this file/)).toBeInTheDocument()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
  })

  it('shows an image, and the preview of a file that has one', async () => {
    files.preview.mockResolvedValue({ ok: false, error: 'The picture is broken.' })
    answer({ kind: 'binary', note: 'This is a binary file, so there is no preview.' })
    const { user, show } = await open({ path: 'public/logo.png' })
    expect(files.preview).toHaveBeenCalledExactlyOnceWith({ path: 'public/logo.png', bases: [ROOT] })
    expect(screen.getByText('The picture is broken.')).toBeInTheDocument()

    answer({ kind: 'markdown', text: '# Hello' })
    await show({ path: 'README.md' })
    expect(line(1)).toHaveTextContent('# Hello')
    await user.click(screen.getByRole('button', { name: 'Show preview' }))
    expect(screen.getByRole('heading', { name: 'Hello' })).toBeInTheDocument()
  })

  it('draws only the lines around the screen of a long file', async () => {
    answer({ text: Array.from({ length: 30_000 }, (_, index) => `const a${index} = ${index}`).join('\n') })
    await open()
    expect(within(list()).getAllByRole('option').length).toBeLessThan(100)
    expect(line(1)).toHaveAttribute('aria-setsize', '30000')
  })
})

describe('a line to show', () => {
  const long = (count: number): string => Array.from({ length: count }, (_, index) => `const a${index} = ${index}`).join('\n')

  it('is found in the file as it is now, also when the tab still has the text from before', async () => {
    const { show } = await open()
    await show({ visible: false })
    answer({ text: long(20) })
    await act(async () => changed())
    const target = { line: 15 }
    await show({ target })
    expect(chosen()).toEqual([15])

    // It does not come back when the file changes while the person reads elsewhere.
    fireEvent.mouseDown(line(3), { button: 0 })
    answer({ text: long(21) })
    await act(async () => changed())
    expect(chosen()).toEqual([3])
    await show({ target: { line: 15 } })
    expect(chosen()).toEqual([15])
  })

  it('is the last one when the file is shorter by now', async () => {
    await open({ target: { line: 150 } })
    expect(chosen()).toEqual([5])
  })
})

describe('asking about lines', () => {
  it('attaches the line that was clicked, with its file', async () => {
    const { user } = await open()
    await user.click(line(4))
    expect(chosen()).toEqual([4])
    await user.click(screen.getByRole('button', { name: 'Ask about line 4' }))
    expect(calls.onAsk).toHaveBeenCalledExactlyOnceWith({
      id: `lines:${PAGE}:4-4`,
      kind: 'file',
      label: 'page.tsx line 4',
      path: PAGE,
      text: `About line 4 of ${PAGE}:\n4:   return greet('Ada')`
    })
  })

  it('chooses more lines with Shift, and by dragging over them', async () => {
    const { user } = await open()
    await user.click(line(3))
    await user.keyboard('{Shift>}')
    await user.click(line(5))
    await user.keyboard('{/Shift}')
    expect(chosen()).toEqual([3, 4, 5])
    expect(screen.getByRole('button', { name: 'Ask about lines 3 to 5' })).toBeInTheDocument()

    fireEvent.mouseDown(line(4), { button: 0 })
    fireEvent.mouseOver(line(2), { buttons: 1 })
    fireEvent.mouseUp(line(2))
    fireEvent.mouseOver(line(1), { buttons: 0 })
    expect(chosen()).toEqual([2, 3, 4])
  })

  it('works with the keyboard alone', async () => {
    const { user } = await open({ changes: [{ runId: '11111111-aaaa', cwd: '/copies/1' }] })
    act(() => list().focus())
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{Shift>}{ArrowDown}{/Shift}')
    expect(chosen()).toEqual([3, 4])
    expect(list()).toHaveAttribute('aria-activedescendant', line(4).id)
    await user.keyboard('{Enter}')
    expect(calls.onAsk.mock.lastCall?.[0]).toMatchObject({
      label: 'page.tsx lines 3 to 4, Run 11111111',
      text: expect.stringMatching(/^About lines 3 to 4 of app\/page\.tsx in the version of Run 11111111:\n3: export/)
    })
    await user.keyboard('{Escape}')
    expect(chosen()).toEqual([])
    expect(screen.queryByRole('button', { name: /^Ask about/ })).not.toBeInTheDocument()
    await user.keyboard('{End}')
    expect(chosen()).toEqual([5])
  })

  it('copies the chosen lines', async () => {
    const { user } = await open()
    await user.click(line(4))
    const setData = vi.fn()
    fireEvent(list(), createEvent.copy(list(), { clipboardData: { setData } }))
    expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', "  return greet('Ada')")
  })

  it('forgets the lines when they change, and keeps them when another line does', async () => {
    const { user } = await open()
    await user.click(line(3))
    answer({ text: `${CODE}\n// The end` })
    await act(async () => changed())
    expect(chosen()).toEqual([3])
    answer({ text: `// First\n${CODE}` })
    await act(async () => changed())
    expect(chosen()).toEqual([])
  })

  it('offers nothing while there is no chat', async () => {
    const { user } = await open({ onAsk: undefined })
    await user.click(line(4))
    expect(chosen()).toEqual([4])
    expect(screen.queryByRole('button', { name: /^Ask about/ })).not.toBeInTheDocument()
  })
})
