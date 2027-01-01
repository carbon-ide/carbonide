import type { ReactElement } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CarbonideApi } from '../../../shared/ipc'
import { CARBONIDE_DARK } from '../../../shared/themes'
import { stubFrameApi } from '../shell/frame.fixtures'
import { CommandPalette, MenuBar, Select } from '../ui'
import { stubDisplay, stubTerminalApi } from './terminal.fixtures'
import { TerminalPanel } from './TerminalPanel'
import { useTerminals } from './useTerminals'

const onAddToChat = vi.fn()
const notice = vi.fn()
let stub: ReturnType<typeof stubTerminalApi>
let api: CarbonideApi
let user: UserEvent

type PanelProps = { root?: string | null; lost?: boolean; asked?: boolean }

function Panel({ root = '/tmp/shop', lost = false, asked = false }: PanelProps): ReactElement {
  const terminals = useTerminals(api, root, lost, CARBONIDE_DARK, asked, notice)
  return (
    <>
      <button type="button" onClick={() => terminals.start()}>
        New terminal
      </button>
      <button type="button" onClick={terminals.show}>
        Show terminal
      </button>
      <TerminalPanel terminals={terminals} visible onAddToChat={onAddToChat} />
    </>
  )
}

const list = (): HTMLElement => screen.getByRole('list', { name: 'Terminals' })
const names = (): string[] =>
  within(list())
    .getAllByRole('listitem')
    .map((row) => within(row).getAllByRole('button')[0]?.textContent ?? '')
const current = (): string | null | undefined =>
  within(list())
    .getAllByRole('button')
    .find((button) => button.getAttribute('aria-current') === 'true')?.textContent
const add = (): Promise<void> => user.click(screen.getByRole('button', { name: 'New terminal' }))
/** Where the keys of a terminal go. */
const field = (name: string): HTMLElement =>
  within(screen.getByRole('group', { name: `Terminal ${name}` })).getByRole('textbox')

/** Opens the search of the first terminal. */
const pressFind = (): boolean =>
  fireEvent.keyDown(field('shell'), { key: 'F', code: 'KeyF', keyCode: 70, ctrlKey: true, shiftKey: true })

/** The next terminal only opens once the returned function is called. */
const openLate = (id = 'late'): (() => void) => {
  let answer: (start: { ok: true; id: string }) => void = () => undefined
  stub.api.open.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
  return () => answer({ ok: true, id })
}

beforeEach(() => {
  stubDisplay()
  stub = stubTerminalApi()
  api = { platform: 'linux', frame: stubFrameApi(), terminal: stub.api } as unknown as CarbonideApi
  user = userEvent.setup()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('terminal panel', () => {
  it('starts nothing by itself, and starts a terminal in the project that has the keyboard', async () => {
    render(<Panel />)
    expect(stub.api.open).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Start a terminal' }))
    expect(stub.api.open).toHaveBeenCalledExactlyOnceWith('/tmp/shop', { cols: 80, rows: 24 })
    expect(names()).toEqual(['shell'])
    expect(field('shell')).toHaveFocus()
    await user.keyboard('l')
    expect(stub.api.write).toHaveBeenLastCalledWith('t1', 'l')
  })

  it('has no terminal without a project', () => {
    render(<Panel root={null} />)
    expect(screen.getByText('Open a project to run commands in its folder.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Start a terminal' })).not.toBeInTheDocument()
  })

  it('lists several terminals, and names them after what runs until they have a name', async () => {
    render(<Panel />)
    await add()
    await add()
    expect(names()).toEqual(['shell', 'shell 2'])
    expect(current()).toBe('shell 2')

    stub.emit({ type: 'program', id: 't1', program: 'vim' })
    expect(names()).toEqual(['vim, running a program', 'shell 2'])
    stub.emit({ type: 'program', id: 't1', program: null })
    expect(names()).toEqual(['shell', 'shell 2'])

    await user.click(screen.getByRole('button', { name: 'Rename shell' }))
    await user.keyboard('dev server{Enter}')
    stub.emit({ type: 'program', id: 't1', program: 'npm' })
    expect(names()).toEqual(['dev server, running a program', 'shell 2'])

    await user.click(within(list()).getByRole('button', { name: /^dev server/ }))
    expect(field('dev server')).toHaveFocus()
    expect(screen.queryByRole('group', { name: 'Terminal shell 2' })).not.toBeInTheDocument()
  })

  it('keeps the old name after Escape, and follows the program again after an empty name', async () => {
    render(<Panel />)
    await add()
    await user.dblClick(within(list()).getByRole('button', { name: 'shell' }))
    await user.keyboard('tests{Escape}')
    expect(names()).toEqual(['shell'])
    const row = within(list()).getByRole('button', { name: 'shell' })
    await waitFor(() => expect(row.isConnected ? row : within(list()).getByRole('button', { name: 'shell' })).toHaveFocus())
    await user.keyboard('{F2}tests{Enter}')
    expect(names()).toEqual(['tests'])
    await user.click(screen.getByRole('button', { name: 'Rename tests' }))
    await user.keyboard('{Backspace}{Enter}')
    expect(names()).toEqual(['shell'])
  })

  it.each(['Enter', 'a click elsewhere'])('still follows the program after %s without a new name', async (end) => {
    render(<Panel />)
    await add()
    stub.emit({ type: 'program', id: 't1', program: 'vim' })
    await user.click(screen.getByRole('button', { name: 'Rename vim' }))
    // The field keeps its text, so the program can change in the meantime.
    stub.emit({ type: 'program', id: 't1', program: 'npm' })
    await (end === 'Enter' ? user.keyboard('{Enter}') : user.click(document.body))
    expect(names()).toEqual(['npm, running a program'])
    stub.emit({ type: 'program', id: 't1', program: null })
    expect(names()).toEqual(['shell'])
  })

  it('does not save a name with the Enter that confirms an input method', async () => {
    render(<Panel />)
    await add()
    await user.click(screen.getByRole('button', { name: 'Rename shell' }))
    const name = screen.getByRole('textbox', { name: 'New name of shell' })
    fireEvent.change(name, { target: { value: 'にほん' } })
    fireEvent.keyDown(name, { key: 'Enter', isComposing: true })
    expect(name).toBeInTheDocument()
    fireEvent.keyDown(name, { key: 'Enter' })
    expect(names()).toEqual(['にほん'])
  })

  it('shows output in its own terminal, and says how much of it is on screen', async () => {
    render(<Panel />)
    await add()
    stub.emit({ type: 'output', id: 't1', text: 'hello' })
    stub.emit({ type: 'output', id: 'other', text: 'not mine' })
    await waitFor(() => expect(stub.api.shown).toHaveBeenCalledExactlyOnceWith('t1', 5))
  })

  it('keeps what arrives before the terminal is in the list', async () => {
    stub.api.open.mockImplementationOnce(async () => {
      stub.emit({ type: 'output', id: 't9', text: 'early' })
      return { ok: true, id: 't9' }
    })
    render(<Panel />)
    await add()
    await waitFor(() => expect(stub.api.shown).toHaveBeenCalledExactlyOnceWith('t9', 5))
  })

  it('closes a quiet terminal at once, and asks before it stops a program', async () => {
    render(<Panel />)
    await add()
    await add()
    await user.click(screen.getByRole('button', { name: 'Close shell 2' }))
    expect(stub.api.close).toHaveBeenLastCalledWith('t2', false)
    expect(names()).toEqual(['shell'])

    stub.api.close.mockResolvedValueOnce({ closed: false, programs: ['npm', 'node'] })
    await user.click(screen.getByRole('button', { name: 'Close shell' }))
    const dialog = screen.getByRole('dialog', { name: 'Close shell?' })
    expect(dialog).toHaveTextContent('Still running: npm, node.')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(names()).toEqual(['shell'])
    expect(stub.api.close).toHaveBeenLastCalledWith('t1', false)

    stub.api.close.mockResolvedValueOnce({ closed: false, programs: ['npm'] })
    await user.click(screen.getByRole('button', { name: 'Close shell' }))
    stub.api.close.mockResolvedValueOnce({ closed: true, left: ['sudo'] })
    await user.click(screen.getByRole('button', { name: 'Stop and close' }))
    expect(stub.api.close).toHaveBeenLastCalledWith('t1', true)
    expect(screen.getByText('No terminal is open')).toBeInTheDocument()
    // The main process sends this notice itself, so a second one here would repeat it.
    expect(notice).not.toHaveBeenCalled()
  })

  it('leaves the keyboard where the person types when a slow close is done', async () => {
    render(
      <>
        <Panel />
        <input aria-label="Message" />
      </>
    )
    await add()
    await add()
    let closed: (result: { closed: true; left: string[] }) => void = () => undefined
    const closeSlowly = async (name: string): Promise<void> => {
      stub.api.close.mockResolvedValueOnce({ closed: false, programs: ['npm'] })
      await user.click(screen.getByRole('button', { name }))
      stub.api.close.mockReturnValueOnce(new Promise((resolve) => (closed = resolve)))
      await user.click(screen.getByRole('button', { name: 'Stop and close' }))
    }
    await closeSlowly('Close shell 2')
    const message = screen.getByRole('textbox', { name: 'Message' })
    await user.click(message)
    closed({ closed: true, left: [] })
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(message).toHaveFocus()

    await add()
    await closeSlowly('Close shell 2')
    closed({ closed: true, left: [] })
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(field('shell')).toHaveFocus()
  })

  it.each([
    ['New terminal', 'types', 'hello'],
    ['New terminal', 'clicks', ''],
    ['Show terminal', 'types', 'hello']
  ])('leaves the keyboard after a slow "%s" where the person %s', async (name, _what, text) => {
    let answer: (start: { ok: true; id: string }) => void = () => undefined
    stub.api.open.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    render(
      <>
        <Panel />
        <input aria-label="Message" />
      </>
    )
    await user.click(screen.getByRole('button', { name }))
    const message = screen.getByRole('textbox', { name: 'Message' })
    await user.click(message)
    if (text) {
      await user.keyboard(text)
    }
    answer({ ok: true, id: 'late' })
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(message).toHaveFocus()
    expect(message).toHaveValue(text)
  })

  it('takes the keyboard after a slow start that the person asked for again', async () => {
    let answer: (start: { ok: true; id: string }) => void = () => undefined
    stub.api.open.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    render(
      <>
        <Panel />
        <input aria-label="Message" />
      </>
    )
    await add()
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'hello')
    await user.click(screen.getByRole('button', { name: 'Show terminal' }))
    answer({ ok: true, id: 'late' })
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(field('shell')).toHaveFocus()
    expect(stub.api.open).toHaveBeenCalledOnce()
  })

  it.each([
    ['while its key is still held down', { key: '`', ctrlKey: true, repeat: true }, false],
    ['when only Alt was pressed', { key: 'Alt', altKey: true }, false],
    ['when the person left the other field again', { key: 'h' }, true]
  ])('takes the keyboard after a slow start %s', async (_what, key, leaves) => {
    const answer = openLate()
    render(
      <>
        <Panel />
        <input aria-label="Message" />
      </>
    )
    const message = screen.getByRole('textbox', { name: 'Message' })
    message.focus()
    // This leaves the keyboard in the message, as Ctrl+` does.
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }))
    fireEvent.keyDown(message, key)
    if (leaves) {
      message.blur()
    }
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(field('shell')).toHaveFocus()
  })

  it('leaves the keyboard after a slow start in the field that a button gave it to', async () => {
    const answer = openLate()
    render(
      <>
        <Panel />
        <button type="button" onClick={() => screen.getByRole('textbox', { name: 'Message' }).focus()}>
          Ask about line 12
        </button>
        <input aria-label="Message" />
      </>
    )
    await add()
    await user.click(screen.getByRole('button', { name: 'Ask about line 12' }))
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus()
  })

  it.each([
    ['radio', 'text'],
    ['checkbox', 'text'],
    ['radio', 'button'],
    ['checkbox', 'button']
  ])('takes the keyboard after a slow start when the person clicked a %s on its %s', async (type, where) => {
    const answer = openLate()
    render(
      <>
        <Panel />
        <label>
          <input type={type} />
          <span>Files</span>
        </label>
      </>
    )
    await add()
    await user.click(where === 'text' ? screen.getByText('Files') : screen.getByLabelText('Files'))
    expect(screen.getByLabelText('Files')).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(field('shell')).toHaveFocus()
  })

  it("leaves the keyboard after a slow start in an agent's page", async () => {
    const answer = openLate()
    render(
      <>
        <Panel />
        <iframe title="Page of an agent" />
      </>
    )
    await add()
    const page = screen.getByTitle('Page of an agent')
    page.focus()
    expect(page).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(page).toHaveFocus()
  })

  it('keeps the terminal that the person types in on screen after a slow start of another one', async () => {
    render(<Panel />)
    await add()
    const answer = openLate()
    await add()
    await user.click(field('shell'))
    await user.keyboard('ls')
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell')
    expect(field('shell')).toHaveFocus()
    await user.keyboard('x')
    expect(stub.api.write).toHaveBeenLastCalledWith('t1', 'x')

    await user.click(within(list()).getByRole('button', { name: 'shell 2' }))
    expect(field('shell 2')).toHaveFocus()
  })

  it('comes to the front after a slow start when the person typed nothing in the other terminal', async () => {
    render(<Panel />)
    await add()
    const answer = openLate()
    field('shell').focus()
    // This leaves the keyboard in the terminal, as the View menu does.
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }))
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell 2')
    expect(field('shell 2')).toHaveFocus()
  })

  it('comes to the front after a slow start when the person asked again after typing in the other terminal', async () => {
    render(<Panel />)
    await add()
    const answer = openLate()
    await add()
    await user.click(field('shell'))
    await user.keyboard('ls')
    // This leaves the keyboard in the terminal, as the View menu does.
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }))
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell 2')
    expect(field('shell 2')).toHaveFocus()
  })

  it('comes to the front after a slow start when the shell that the person typed in has ended', async () => {
    render(<Panel />)
    await add()
    const answer = openLate()
    await add()
    await user.click(field('shell'))
    await user.keyboard('exit')
    stub.emit({ type: 'exit', id: 't1', code: 130 })
    expect(field('shell')).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell, ended', 'shell 2']))
    expect(current()).toBe('shell 2')
    expect(field('shell 2')).toHaveFocus()
  })

  it('comes to the front after a slow start when the terminal that the person typed in is gone', async () => {
    render(<Panel />)
    await add()
    await add()
    const answer = openLate()
    await add()
    await user.click(field('shell 2'))
    await user.keyboard('exit')
    stub.emit({ type: 'exit', id: 't2', code: 0 })
    expect(field('shell')).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell 2')
    expect(field('shell 2')).toHaveFocus()
  })

  it.each([
    ['comes to the front', 'only copied from', 'linux', { key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true }, 'shell 2'],
    ['comes to the front', 'only copied from', 'darwin', { key: 'c', code: 'KeyC', metaKey: true }, 'shell 2'],
    ['stays in the list', 'pasted in', 'linux', { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true }, 'shell'],
    ['stays in the list', 'pasted in', 'darwin', { key: 'v', code: 'KeyV', metaKey: true }, 'shell']
  ])('%s after a slow start when the person %s the other terminal on %s', async (_what, _did, platform, key, front) => {
    api = { ...api, platform } as CarbonideApi
    render(<Panel />)
    await add()
    const answer = openLate()
    await add()
    await user.click(field('shell'))
    fireEvent.keyDown(field('shell'), key)
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe(front)
    expect(field(front)).toHaveFocus()
  })

  it.each(['', 'err'])('keeps the search of a terminal with "%s" in it after a slow start of another one', async (text) => {
    render(<Panel />)
    await add()
    const answer = openLate()
    await add()
    field('shell').focus()
    fireEvent.keyDown(field('shell'), { key: 'F', code: 'KeyF', keyCode: 70, ctrlKey: true, shiftKey: true })
    const find = screen.getByRole('searchbox', { name: 'Find in terminal' })
    if (text) {
      await user.type(find, text)
    }
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell')
    expect(screen.getByRole('searchbox', { name: 'Find in terminal' })).toBe(find)
    expect(find).toHaveFocus()
    expect(find).toHaveValue(text)
  })

  it.each([
    ['comes to the front', '', 'shell 2'],
    ['stays in the list', 'err', 'shell']
  ])('%s after a slow start from an open search when the person then types "%s" in it', async (_what, text, front) => {
    render(<Panel />)
    await add()
    pressFind()
    const find = screen.getByRole('searchbox', { name: 'Find in terminal' })
    expect(find).toHaveFocus()
    const answer = openLate()
    // This leaves the keyboard in the search, as the View menu does.
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }))
    if (text) {
      await user.keyboard(text)
    }
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe(front)
    expect(text ? find : field('shell 2')).toHaveFocus()
  })

  it('takes the place of an ended terminal after a slow start, also when the person searches in that one', async () => {
    render(<Panel />)
    await add()
    stub.emit({ type: 'exit', id: 't1', code: 3 })
    const answer = openLate()
    await user.click(screen.getByRole('button', { name: 'Start again' }))
    pressFind()
    await user.keyboard('err')
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(current()).toBe('shell')
    expect(screen.getByRole('searchbox', { name: 'Find in terminal' })).toHaveFocus()
  })

  it.each(['a message', 'a dialog', 'the new terminal'])(
    'does not give the keyboard to a search that was left open after a slow start, but to %s',
    async (where) => {
      render(
        <>
          <Panel />
          <input aria-label="Message" />
        </>
      )
      await add()
      pressFind()
      const answer = openLate()
      await add()
      if (where === 'a message') {
        await user.type(screen.getByRole('textbox', { name: 'Message' }), 'hello')
      } else if (where === 'a dialog') {
        stub.api.close.mockResolvedValueOnce({ closed: false, programs: ['npm'] })
        await user.click(screen.getByRole('button', { name: 'Close shell' }))
        expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
      }
      answer()
      await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
      expect(current()).toBe('shell 2')
      expect(screen.queryByRole('search')).not.toBeInTheDocument()
      expect(
        where === 'a message'
          ? screen.getByRole('textbox', { name: 'Message' })
          : where === 'a dialog'
            ? screen.getByRole('button', { name: 'Cancel' })
            : field('shell 2')
      ).toHaveFocus()
    }
  )

  it('keeps the question about a paste and its terminal after a slow start of another one', async () => {
    render(<Panel />)
    await add()
    const answer = openLate()
    await add()
    field('shell').focus()
    fireEvent.paste(field('shell'), { clipboardData: { getData: () => 'make\nrm -r build\n' } })
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell')
    expect(cancel).toHaveFocus()
    await user.click(cancel)
    expect(field('shell')).toHaveFocus()
  })

  it('leaves the keyboard after a slow start in an open dialog', async () => {
    render(<Panel />)
    await add()
    const answer = openLate()
    await add()
    stub.api.close.mockResolvedValueOnce({ closed: false, programs: ['npm'] })
    await user.click(screen.getByRole('button', { name: 'Close shell' }))
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell 2')
    expect(cancel).toHaveFocus()
  })

  it('keeps the terminal that the person typed in under an open dialog after a slow start of another one', async () => {
    render(<Panel />)
    await add()
    const answer = openLate()
    await add()
    await user.click(field('shell'))
    await user.keyboard('ls')
    stub.api.close.mockResolvedValueOnce({ closed: false, programs: ['npm'] })
    await user.click(screen.getByRole('button', { name: 'Close shell' }))
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell')
    expect(cancel).toHaveFocus()
  })

  it.each([
    ['stays in the list', 'typed in the other terminal', 'ls', 'shell'],
    ['comes to the front', 'typed nothing in the other terminal', '', 'shell 2']
  ])('%s after a slow start under an open menu when the person %s', async (_what, _did, text, front) => {
    const onSelect = vi.fn()
    render(
      <>
        <MenuBar menus={[{ label: 'Edit', items: [{ id: 'paste', title: 'Paste' }] }]} onSelect={onSelect} />
        <Panel />
      </>
    )
    await add()
    const answer = openLate()
    await add()
    await user.click(field('shell'))
    if (text) {
      await user.keyboard(text)
    }
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }))
    const menu = screen.getByRole('menu', { name: 'Edit' })
    expect(menu).toHaveFocus()
    // The pointer moves the keyboard on inside the menu.
    const paste = screen.getByRole('menuitem', { name: 'Paste' })
    await user.hover(paste)
    expect(paste).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe(front)
    expect(paste).toHaveFocus()
    // It runs right after the menu goes. The paste arrives later.
    let pastesInto: Element | null | undefined
    const observer = new MutationObserver(() => {
      if (pastesInto === undefined && !menu.isConnected) {
        pastesInto = document.activeElement
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    await user.click(paste)
    observer.disconnect()
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('paste')
    expect(pastesInto).toBe(field(front))
    expect(field(front)).toHaveFocus()
  })

  it.each([
    ['Paste', 'a message', <input key="target" aria-label="Target" />],
    ['Copy', 'the lines of a file', <div key="target" role="listbox" aria-label="Target" tabIndex={0} />]
  ])('leaves the keyboard to %s in a menu that works on %s after a slow start', async (title, _what, target) => {
    render(
      <>
        <MenuBar menus={[{ label: 'Edit', items: [{ id: 'command', title }] }]} onSelect={vi.fn()} />
        <Panel />
        {target}
      </>
    )
    await add()
    const answer = openLate()
    const element = screen.getByLabelText('Target')
    element.focus()
    // This leaves the keyboard where it is, as the View menu does.
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }))
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }))
    answer()
    await waitFor(() => expect(current()).toBe('shell 2'))
    await user.click(screen.getByRole('menuitem', { name: title }))
    expect(element).toHaveFocus()
  })

  it.each([
    ['leaves the keyboard in a folder that the person opened with a key', '{ArrowRight}'],
    ['takes the keyboard from a folder that the person did not use', '']
  ])('%s when a menu closes after a slow start', async (_what, keys) => {
    render(
      <>
        <MenuBar menus={[{ label: 'View', items: [{ id: 'changes', title: 'Go to changes' }] }]} onSelect={vi.fn()} />
        <Panel />
        <button type="button">src</button>
      </>
    )
    const answer = openLate()
    const folder = screen.getByRole('button', { name: 'src' })
    folder.focus()
    // This leaves the keyboard in the folder, as the key for the terminal does.
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }))
    if (keys) {
      await user.keyboard(keys)
    }
    await user.click(screen.getByRole('menuitem', { name: 'View' }))
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(keys ? folder : field('shell')).toHaveFocus()
  })

  it('leaves selected text to Copy in a menu after a slow start', async () => {
    render(
      <>
        <MenuBar menus={[{ label: 'Edit', items: [{ id: 'copy', title: 'Copy' }] }]} onSelect={vi.fn()} />
        <Panel />
        <p>npm test</p>
      </>
    )
    await add()
    const answer = openLate()
    await add()
    // A click on text leaves nothing with the keyboard.
    await user.click(screen.getByText('npm test'))
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }))
    // Every `focus()` clears the selection in jsdom, but not in a browser. So it comes last, and no mouse moves to Copy.
    document.getSelection()?.selectAllChildren(screen.getByText('npm test'))
    answer()
    await waitFor(() => expect(current()).toBe('shell 2'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(document.body).toHaveFocus()
    expect(document.getSelection()?.toString()).toBe('npm test')
  })

  it('keeps the terminal that the person typed in when they go from one open menu to the next', async () => {
    render(
      <>
        <MenuBar
          menus={[
            { label: 'Edit', items: [{ id: 'paste', title: 'Paste' }] },
            { label: 'View', items: [{ id: 'changes', title: 'Go to changes' }] }
          ]}
          onSelect={vi.fn()}
        />
        <Panel />
      </>
    )
    await add()
    const answer = openLate()
    await add()
    await user.click(field('shell'))
    await user.keyboard('ls')
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }))
    await user.hover(screen.getByRole('menuitem', { name: 'View' }))
    expect(screen.getByRole('menu', { name: 'View' })).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell')
  })

  it.each([
    ['a file', <button key="target" type="button">cart.ts</button>],
    ['the map, which takes no keyboard', <p key="target">cart.ts</p>]
  ])('comes to the front under an open menu after a slow start when the person clicked %s', async (_what, target) => {
    render(
      <>
        <MenuBar menus={[{ label: 'Edit', items: [{ id: 'paste', title: 'Paste' }] }]} onSelect={vi.fn()} />
        <Panel />
        {target}
      </>
    )
    await add()
    const answer = openLate()
    await add()
    await user.click(field('shell'))
    await user.keyboard('ls')
    await user.click(screen.getByText('cart.ts'))
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }))
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell 2')
  })

  it.each([
    ['leaves the keyboard in the list that a command chosen with a key went to', 'key', true],
    ['leaves the keyboard in the list that a command chosen with the mouse went to', 'mouse', true],
    ['takes the keyboard when the palette only closed again', 'key', false]
  ])('%s after a slow start', async (_what, by, moves) => {
    const view = (open: boolean): ReactElement => (
      <>
        <Panel />
        <button type="button">cart.ts, changed</button>
        <CommandPalette open={open} items={[{ id: 'changes', title: 'Go to changes' }]} />
      </>
    )
    const { rerender } = render(view(false))
    const answer = openLate()
    await add()
    rerender(view(true))
    await (by === 'key' ? user.keyboard('changes') : user.click(screen.getByRole('option', { name: 'Go to changes' })))
    rerender(view(false))
    const file = screen.getByRole('button', { name: 'cart.ts, changed' })
    if (moves) {
      file.focus()
    } else {
      expect(screen.getByRole('button', { name: 'New terminal' })).toHaveFocus()
    }
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(moves ? file : field('shell')).toHaveFocus()
  })

  it('leaves the keyboard in the list that a command of an open menu goes to after a slow start', async () => {
    const goToChanges = (): void => screen.getByRole('button', { name: 'cart.ts, changed' }).focus()
    render(
      <>
        <MenuBar menus={[{ label: 'View', items: [{ id: 'changes', title: 'Go to changes' }] }]} onSelect={goToChanges} />
        <Panel />
        <button type="button">cart.ts, changed</button>
      </>
    )
    const answer = openLate()
    await add()
    await user.click(screen.getByRole('menuitem', { name: 'View' }))
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    await user.click(screen.getByRole('menuitem', { name: 'Go to changes' }))
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'cart.ts, changed' })).toHaveFocus()
  })

  it.each(['after', 'before'])(
    'leaves the keyboard in the list that a command went to when the terminal opens %s a second menu closes',
    async (when) => {
      const goToChanges = (): void => screen.getByRole('button', { name: 'cart.ts, changed' }).focus()
      render(
        <>
          <MenuBar menus={[{ label: 'View', items: [{ id: 'changes', title: 'Go to changes' }] }]} onSelect={goToChanges} />
          <Panel />
          <button type="button">cart.ts, changed</button>
        </>
      )
      const answer = openLate()
      await add()
      await user.click(screen.getByRole('menuitem', { name: 'View' }))
      await user.click(screen.getByRole('menuitem', { name: 'Go to changes' }))
      const file = screen.getByRole('button', { name: 'cart.ts, changed' })
      expect(file).toHaveFocus()
      await user.click(screen.getByRole('menuitem', { name: 'View' }))
      if (when === 'before') {
        answer()
        await waitFor(() => expect(names()).toEqual(['shell']))
      }
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
      if (when === 'after') {
        answer()
        await waitFor(() => expect(names()).toEqual(['shell']))
      }
      expect(file).toHaveFocus()
    }
  )

  it.each([
    ['leaves the keyboard in the list that a command went to', 'after', 'Go to changes'],
    ['leaves the keyboard in the list that a command went to', 'before', 'Go to changes'],
    ['takes the keyboard from the card', 'after', null],
    ['takes the keyboard from the card', 'before', null]
  ])('%s after a click on a file gave it to a card, when it opens %s the menu closes', async (_what, when, command) => {
    const focus = (name: string): void => screen.getByRole('button', { name }).focus()
    render(
      <>
        <MenuBar
          menus={[{ label: 'View', items: [{ id: 'changes', title: 'Go to changes' }] }]}
          onSelect={() => focus('cart.ts, changed')}
        />
        <Panel />
        <button type="button" onClick={() => focus('Card of cart.ts')}>
          cart.ts, changed
        </button>
        <button type="button">Card of cart.ts</button>
      </>
    )
    const answer = openLate()
    await add()
    await user.click(screen.getByRole('button', { name: 'cart.ts, changed' }))
    expect(screen.getByRole('button', { name: 'Card of cart.ts' })).toHaveFocus()
    await user.click(screen.getByRole('menuitem', { name: 'View' }))
    if (when === 'before') {
      answer()
      await waitFor(() => expect(names()).toEqual(['shell']))
    }
    await (command ? user.click(screen.getByRole('menuitem', { name: command })) : user.keyboard('{Escape}'))
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    if (when === 'after') {
      answer()
      await waitFor(() => expect(names()).toEqual(['shell']))
    }
    expect(command ? screen.getByRole('button', { name: 'cart.ts, changed' }) : field('shell')).toHaveFocus()
  })

  it.each([
    ['a click gave it to', 'cart.ts', null],
    ['a command went to and that was clicked then', 'Line of cart.ts', 'Go to file']
  ])('takes the keyboard after a menu closes from the tab of a file that %s', async (_what, target, command) => {
    const openFile = (): void => screen.getByLabelText('Tab of cart.ts').focus()
    render(
      <>
        <MenuBar menus={[{ label: 'View', items: [{ id: 'file', title: 'Go to file' }] }]} onSelect={openFile} />
        <Panel />
        <button type="button" onClick={openFile}>
          cart.ts
        </button>
        <section tabIndex={-1} aria-label="Tab of cart.ts">
          <p>Line of cart.ts</p>
        </section>
      </>
    )
    const answer = openLate()
    await add()
    if (command) {
      await user.click(screen.getByRole('menuitem', { name: 'View' }))
      await user.click(screen.getByRole('menuitem', { name: command }))
    }
    await user.click(screen.getByText(target))
    expect(screen.getByLabelText('Tab of cart.ts')).toHaveFocus()
    await user.click(screen.getByRole('menuitem', { name: 'View' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(screen.getByLabelText('Tab of cart.ts')).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(field('shell')).toHaveFocus()
  })

  it('leaves the keyboard in the list that a command went to after the window was minimized', async () => {
    const goToChanges = (): void => screen.getByRole('button', { name: 'cart.ts, changed' }).focus()
    render(
      <>
        <MenuBar menus={[{ label: 'View', items: [{ id: 'changes', title: 'Go to changes' }] }]} onSelect={goToChanges} />
        <Panel />
        <button type="button">cart.ts, changed</button>
        <button type="button">Minimize</button>
      </>
    )
    const answer = openLate()
    await add()
    await user.click(screen.getByRole('menuitem', { name: 'View' }))
    await user.click(screen.getByRole('menuitem', { name: 'Go to changes' }))
    const file = screen.getByRole('button', { name: 'cart.ts, changed' })
    // The press moves no keyboard, and the file gets its focus event again when the window comes back.
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Minimize' }))
    fireEvent.blur(window)
    fireEvent.focusIn(file)
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(file).toHaveFocus()
  })

  it.each([
    ['minimized', 'Minimize'],
    ['maximized', 'Maximize']
  ])('takes the keyboard from a clicked folder after the window was %s', async (_, control) => {
    render(
      <>
        <MenuBar menus={[{ label: 'View', items: [{ id: 'changes', title: 'Go to changes' }] }]} onSelect={vi.fn()} />
        <Panel />
        <button type="button">src</button>
        <div onMouseDown={(event) => event.preventDefault()}>
          <button type="button">{control}</button>
        </div>
      </>
    )
    const answer = openLate()
    await add()
    await user.click(screen.getByRole('menuitem', { name: 'View' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    const folder = screen.getByRole('button', { name: 'src' })
    await user.click(folder)
    await user.click(screen.getByRole('button', { name: control }))
    expect(folder).toHaveFocus()
    if (control === 'Minimize') {
      // The folder loses the keyboard and gets it back with the window, but stays the active element all along.
      fireEvent.focusOut(folder)
      fireEvent.blur(window)
      fireEvent.focusIn(folder)
    }
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(field('shell')).toHaveFocus()
  })

  it('takes the keyboard from a clicked folder after the window was maximized over the palette', async () => {
    const view = (open: boolean): ReactElement => (
      <>
        <Panel />
        <button type="button">src</button>
        <div onMouseDown={(event) => event.preventDefault()}>
          <button type="button">Maximize</button>
        </div>
        <CommandPalette open={open} items={[]} />
      </>
    )
    const { rerender } = render(view(false))
    const answer = openLate()
    await add()
    const folder = screen.getByRole('button', { name: 'src' })
    await user.click(folder)
    rerender(view(true))
    const search = document.activeElement
    expect(folder).not.toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Maximize' }))
    expect(search).toHaveFocus()
    // After a key, the folder gets the keyboard back without counting as clicked again.
    await user.keyboard('{Escape}')
    rerender(view(false))
    expect(folder).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(field('shell')).toHaveFocus()
  })

  it('takes the keyboard from a select after one of its options was clicked', async () => {
    const options = [
      { value: 'a', label: 'Model A' },
      { value: 'b', label: 'Model B' }
    ]
    render(
      <>
        <MenuBar menus={[{ label: 'View', items: [{ id: 'changes', title: 'Go to changes' }] }]} onSelect={vi.fn()} />
        <Panel />
        <Select label="Model" value="a" options={options} />
      </>
    )
    const answer = openLate()
    await add()
    await user.click(screen.getByRole('menuitem', { name: 'View' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    const model = screen.getByRole('combobox', { name: 'Model' })
    await user.click(model)
    await user.click(screen.getByRole('option', { name: 'Model B' }))
    expect(model).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(field('shell')).toHaveFocus()
  })

  it('takes the keyboard from a clicked folder after a press on the scroll bar around it', async () => {
    render(
      <>
        <MenuBar menus={[{ label: 'View', items: [{ id: 'changes', title: 'Go to changes' }] }]} onSelect={vi.fn()} />
        <Panel />
        <div data-testid="files">
          <button type="button">src</button>
        </div>
      </>
    )
    const answer = openLate()
    await add()
    await user.click(screen.getByRole('menuitem', { name: 'View' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    const folder = screen.getByRole('button', { name: 'src' })
    await user.click(folder)
    // A scroll bar sends its press to the part that scrolls, and moves no keyboard.
    fireEvent.mouseDown(screen.getByTestId('files'))
    expect(folder).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(field('shell')).toHaveFocus()
  })

  it.each([
    ['on the map', false],
    ['on the map to close a menu', true]
  ])('leaves the keyboard in a file that a command went to after a click on it and then %s', async (_, menuOpen) => {
    const goToChanges = (): void => screen.getByRole('button', { name: 'cart.ts, changed' }).focus()
    render(
      <>
        <MenuBar menus={[{ label: 'View', items: [{ id: 'changes', title: 'Go to changes' }] }]} onSelect={goToChanges} />
        <Panel />
        <button type="button">cart.ts, changed</button>
        <p>Map</p>
      </>
    )
    const answer = openLate()
    await add()
    const file = screen.getByRole('button', { name: 'cart.ts, changed' })
    await user.click(file)
    if (menuOpen) {
      await user.click(screen.getByRole('menuitem', { name: 'View' }))
    }
    await user.click(screen.getByText('Map'))
    expect(document.body).toHaveFocus()
    await user.click(screen.getByRole('menuitem', { name: 'View' }))
    await user.click(screen.getByRole('menuitem', { name: 'Go to changes' }))
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(file).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(file).toHaveFocus()
  })

  it('takes the keyboard after a slow start from a folder that was clicked after the palette', async () => {
    const view = (open: boolean): ReactElement => (
      <>
        <Panel />
        <button type="button">src</button>
        <CommandPalette open={open} items={[]} />
      </>
    )
    const { rerender } = render(view(false))
    const answer = openLate()
    await add()
    rerender(view(true))
    await user.keyboard('a')
    rerender(view(false))
    await user.click(screen.getByRole('button', { name: 'src' }))
    answer()
    await waitFor(() => expect(names()).toEqual(['shell']))
    expect(field('shell')).toHaveFocus()
  })

  it('forgets after a slow start that the palette was used during it', async () => {
    const view = (open: boolean): ReactElement => (
      <>
        <Panel />
        <input type="checkbox" aria-label="Wrap lines" />
        <CommandPalette open={open} items={[]} />
      </>
    )
    const { rerender } = render(view(false))
    const first = openLate('first')
    await add()
    rerender(view(true))
    await user.keyboard('a')
    rerender(view(false))
    first()
    await waitFor(() => expect(field('shell')).toHaveFocus())

    const second = openLate('second')
    await add()
    await user.click(screen.getByRole('checkbox', { name: 'Wrap lines' }))
    second()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(field('shell 2')).toHaveFocus()
  })

  it.each(['after', 'before'])(
    'takes the keyboard from the button that opened the palette when it opens %s that closes',
    async (when) => {
      const view = (open: boolean): ReactElement => (
        <>
          <Panel />
          <button type="button">Search</button>
          <CommandPalette open={open} items={[{ id: 'thread', title: 'A thread' }]} />
        </>
      )
      const { rerender } = render(view(false))
      const answer = openLate()
      await add()
      const search = screen.getByRole('button', { name: 'Search' })
      await user.click(search)
      rerender(view(true))
      await user.keyboard('thread')
      if (when === 'before') {
        answer()
        await waitFor(() => expect(names()).toEqual(['shell']))
      }
      rerender(view(false))
      if (when === 'after') {
        expect(search).toHaveFocus()
        answer()
      }
      await waitFor(() => expect(names()).toEqual(['shell']))
      await waitFor(() => expect(field('shell')).toHaveFocus())
    }
  )

  it.each([
    ['takes the keyboard from a button', 'after', 'button'],
    ['takes the keyboard from a button', 'before', 'button'],
    ['takes the keyboard from the tab of a file', 'after', 'tab'],
    ['leaves the keyboard in a message', 'after', 'message'],
    ['leaves the keyboard in a message', 'before', 'message']
  ])('%s where the palette was opened with its key when it opens %s that closes', async (_what, when, from) => {
    const view = (open: boolean): ReactElement => (
      <>
        <Panel />
        {from === 'button' ? (
          <button type="button" aria-label="Target" />
        ) : from === 'tab' ? (
          <section tabIndex={-1} aria-label="Target" />
        ) : (
          <input aria-label="Target" />
        )}
        <CommandPalette open={open} items={[]} />
      </>
    )
    const { rerender } = render(view(false))
    const answer = openLate()
    const target = screen.getByLabelText('Target')
    target.focus()
    // This leaves the keyboard where it is, as the key for the terminal does.
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }))
    await user.keyboard('{Control>}k{/Control}')
    rerender(view(true))
    await user.keyboard('a')
    if (when === 'before') {
      answer()
      await waitFor(() => expect(names()).toEqual(['shell']))
    }
    rerender(view(false))
    if (when === 'after') {
      expect(target).toHaveFocus()
      answer()
    }
    await waitFor(() => expect(names()).toEqual(['shell']))
    await waitFor(() => expect(from === 'message' ? target : field('shell')).toHaveFocus())
  })

  it('leaves the keyboard alone when the new terminal ended before the dialog over it closes', async () => {
    render(<Panel />)
    await add()
    const answer = openLate()
    await add()
    stub.api.close.mockResolvedValueOnce({ closed: false, programs: ['npm'] })
    // This leaves the keyboard where it is, so the dialog gives it back there.
    fireEvent.click(screen.getByRole('button', { name: 'Close shell' }))
    const cancel = await screen.findByRole('button', { name: 'Cancel' })
    answer()
    await waitFor(() => expect(current()).toBe('shell 2'))
    stub.emit({ type: 'exit', id: 'late', code: 0 })
    expect(names()).toEqual(['shell'])
    await user.click(cancel)
    expect(screen.getByRole('button', { name: 'New terminal' })).toHaveFocus()
  })

  it.each([
    ['gives the keyboard to the new terminal', ''],
    ['leaves the keyboard in the message that the person wrote', 'hello']
  ])('%s when a dialog closes after a slow start', async (_what, text) => {
    render(
      <>
        <Panel />
        <input aria-label="Message" />
      </>
    )
    await add()
    const answer = openLate()
    await add()
    const message = screen.getByRole('textbox', { name: 'Message' })
    if (text) {
      await user.type(message, text)
    }
    stub.api.close.mockResolvedValueOnce({ closed: false, programs: ['npm'] })
    // This leaves the keyboard where it is, so the dialog gives it back there.
    fireEvent.click(screen.getByRole('button', { name: 'Close shell' }))
    const cancel = await screen.findByRole('button', { name: 'Cancel' })
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(cancel).toHaveFocus()
    await user.click(cancel)
    expect(text ? message : field('shell 2')).toHaveFocus()
  })

  it('keeps the terminal that had the keyboard all along under an open palette after a slow start', async () => {
    const view = (open: boolean): ReactElement => (
      <>
        <Panel />
        <CommandPalette open={open} items={[]} />
      </>
    )
    const { rerender } = render(view(false))
    await add()
    const answer = openLate()
    field('shell').focus()
    // This leaves the keyboard in the terminal, as the View menu does.
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }))
    await user.keyboard('ls')
    rerender(view(true))
    expect(screen.getByRole('searchbox', { name: 'Search commands' })).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell')
    rerender(view(false))
    expect(field('shell')).toHaveFocus()
  })

  it('keeps the search that the person typed in under an open dialog after a slow start of another one', async () => {
    render(<Panel />)
    await add()
    const answer = openLate()
    await add()
    pressFind()
    const find = screen.getByRole('searchbox', { name: 'Find in terminal' })
    await user.type(find, 'err')
    stub.api.close.mockResolvedValueOnce({ closed: false, programs: ['npm'] })
    await user.click(screen.getByRole('button', { name: 'Close shell' }))
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell')
    expect(screen.getByRole('searchbox', { name: 'Find in terminal' })).toBe(find)
    expect(find).toHaveValue('err')
    expect(cancel).toHaveFocus()
  })

  it('keeps the search that the person only clicked through under an open dialog after a slow start', async () => {
    render(<Panel />)
    await add()
    stub.emit({ type: 'output', id: 't1', text: 'err one\r\nerr two\r\n' })
    await waitFor(() => expect(stub.api.shown).toHaveBeenCalled())
    pressFind()
    const find = screen.getByRole('searchbox', { name: 'Find in terminal' })
    await user.type(find, 'err')
    const next = screen.getByRole('button', { name: 'Next' })
    await waitFor(() => expect(next).toBeEnabled())
    const answer = openLate()
    await add()
    await user.click(next)
    stub.api.close.mockResolvedValueOnce({ closed: false, programs: ['npm'] })
    await user.click(screen.getByRole('button', { name: 'Close shell' }))
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell')
    expect(screen.getByRole('searchbox', { name: 'Find in terminal' })).toBe(find)
    expect(find).toHaveValue('err')
    expect(cancel).toHaveFocus()
  })

  it('comes to the front under an open dialog after a slow start when the person left the other terminal', async () => {
    render(
      <>
        <Panel />
        <input aria-label="Message" />
      </>
    )
    await add()
    const answer = openLate()
    await add()
    await user.click(field('shell'))
    await user.keyboard('ls')
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'hello')
    stub.api.close.mockResolvedValueOnce({ closed: false, programs: ['npm'] })
    await user.click(screen.getByRole('button', { name: 'Close shell' }))
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell 2')
    expect(cancel).toHaveFocus()
  })

  it.each([
    ['a file', 'treeitem', 'cart.ts'],
    ['a button of the panel', 'button', 'Close shell']
  ])('comes to the front under an open palette after a slow start when the person went on to %s', async (_what, role, name) => {
    const view = (open: boolean): ReactElement => (
      <>
        <Panel />
        <div tabIndex={0} role="treeitem" aria-selected={false}>
          cart.ts
        </div>
        <CommandPalette open={open} items={[]} />
      </>
    )
    const { rerender } = render(view(false))
    await add()
    const answer = openLate()
    await add()
    await user.click(field('shell'))
    await user.keyboard('ls')
    const next = screen.getByRole(role, { name })
    next.focus()
    fireEvent.keyDown(next, { key: 'k', code: 'KeyK', ctrlKey: true })
    rerender(view(true))
    expect(screen.getByRole('searchbox', { name: 'Search commands' })).toHaveFocus()
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell 2')
  })

  it('comes to the front after a slow start from an open search when the person only typed in the palette', async () => {
    const view = (open: boolean): ReactElement => (
      <>
        <Panel />
        <CommandPalette open={open} items={[]} />
      </>
    )
    const { rerender } = render(view(false))
    await add()
    pressFind()
    const answer = openLate()
    // This leaves the keyboard in the search, as the View menu does.
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }))
    rerender(view(true))
    const search = screen.getByRole('searchbox', { name: 'Search commands' })
    await user.type(search, 'thread')
    answer()
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    expect(current()).toBe('shell 2')
    expect(search).toHaveFocus()
    expect(search).toHaveValue('thread')
  })

  it('takes the place of an ended terminal after a slow start, also when the person typed in that one', async () => {
    render(<Panel />)
    await add()
    stub.emit({ type: 'exit', id: 't1', code: 3 })
    const answer = openLate()
    await user.click(screen.getByRole('button', { name: 'Start again' }))
    field('shell').focus()
    await user.keyboard('l')
    answer()
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(names()).toEqual(['shell'])
    expect(field('shell')).toHaveFocus()
    await user.keyboard('x')
    expect(stub.api.write).toHaveBeenLastCalledWith('late', 'x')
  })

  it('gives the keyboard to the next terminal in the same moment that the closed one goes', async () => {
    render(<Panel />)
    await add()
    await add()
    let closed: (result: { closed: true; left: string[] }) => void = () => undefined
    stub.api.close.mockReturnValueOnce(new Promise((resolve) => (closed = resolve)))
    await user.click(screen.getByRole('button', { name: 'Close shell 2' }))
    // It runs right after the change of the page, before any later work of React.
    let focused: Element | null | undefined
    const observer = new MutationObserver(() => {
      if (focused === undefined && names().length === 1) {
        focused = document.activeElement
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    closed({ closed: true, left: [] })
    await waitFor(() => expect(focused).toBeDefined())
    observer.disconnect()
    expect(focused).toBe(field('shell'))
  })

  it('removes a shell that ended, and keeps one that failed with its output', async () => {
    render(<Panel />)
    await add()
    await add()
    stub.emit({ type: 'exit', id: 't2', code: 0 })
    expect(names()).toEqual(['shell'])
    stub.emit({ type: 'exit', id: 't1', code: 3 })
    expect(names()).toEqual(['shell, ended'])
    expect(screen.getByRole('alert')).toHaveTextContent('The shell ended with code 3.')
    await user.click(screen.getByRole('button', { name: 'Start again' }))
    expect(names()).toEqual(['shell'])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(stub.api.open).toHaveBeenCalledTimes(3)
  })

  it('does not take the keyboard when a terminal in the back ends', async () => {
    render(<Panel />)
    await add()
    await add()
    screen.getByRole('button', { name: 'New terminal' }).focus()
    stub.emit({ type: 'exit', id: 't2', code: 0 })
    expect(screen.getByRole('button', { name: 'New terminal' })).toHaveFocus()
  })

  it('says why the shell did not start, and tries again', async () => {
    const error = 'The shell /bin/nope was not found.'
    stub.api.open.mockResolvedValueOnce({ ok: false, error })
    render(<Panel />)
    await add()
    expect(screen.getByRole('alert')).toHaveTextContent(error)
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(names()).toEqual(['shell'])
  })

  it('keeps the terminal that the person types in on screen when another one fails to start late', async () => {
    render(<Panel />)
    await add()
    let answer: (start: { ok: false; error: string }) => void = () => undefined
    stub.api.open.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    await add()
    await user.click(field('shell'))
    await user.keyboard('ls')
    answer({ ok: false, error: 'Too many terminals are open.' })
    await waitFor(() =>
      expect(notice).toHaveBeenCalledExactlyOnceWith('The new terminal did not start. Too many terminals are open.')
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(field('shell')).toHaveFocus()
  })

  it('pastes several lines only after a yes', async () => {
    render(<Panel />)
    await add()
    const paste = (): boolean =>
      fireEvent.paste(field('shell'), { clipboardData: { getData: () => 'make\nrm -r build\n' } })
    paste()
    const dialog = screen.getByRole('dialog', { name: 'Paste 2 lines?' })
    expect(dialog).toHaveTextContent('rm -r build')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(stub.api.write).not.toHaveBeenCalled()
    paste()
    await user.click(screen.getByRole('button', { name: 'Paste' }))
    expect(stub.api.write).toHaveBeenCalledExactlyOnceWith('t1', 'make\rrm -r build\r')
  })

  it('has the text for a screen reader only while one is in use or the person asks for it', async () => {
    const readable = (): number => document.querySelectorAll('.xterm-accessibility').length
    const { rerender } = render(<Panel />)
    await add()
    expect(readable()).toBe(0)
    stub.tellScreenReader(true)
    expect(readable()).toBe(1)
    await add()
    expect(readable()).toBe(2)
    stub.tellScreenReader(false)
    expect(readable()).toBe(0)
    rerender(<Panel asked />)
    expect(readable()).toBe(2)
  })

  it('has the text for a screen reader that ran before the window opened', async () => {
    stub.api.screenReader.mockResolvedValueOnce(true)
    render(<Panel />)
    await add()
    expect(document.querySelectorAll('.xterm-accessibility')).toHaveLength(1)
  })

  it('finds text in the output,and adds a selection to the chat only when asked', async () => {
    render(<Panel />)
    await add()
    stub.emit({ type: 'output', id: 't1', text: 'build failed\r\n' })
    await waitFor(() => expect(stub.api.shown).toHaveBeenCalled())
    fireEvent.keyDown(field('shell'), { key: 'F', code: 'KeyF', keyCode: 70, ctrlKey: true, shiftKey: true })
    const find = screen.getByRole('searchbox', { name: 'Find in terminal' })
    expect(find).toHaveFocus()
    await user.type(find, 'failed')
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 of 1'))
    expect(onAddToChat).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Add to chat' }))
    expect(onAddToChat).toHaveBeenCalledExactlyOnceWith('failed')
    await user.click(find)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('search')).not.toBeInTheDocument()
    expect(field('shell')).toHaveFocus()
  })

  it('goes back to the open search with the same key', async () => {
    render(<Panel />)
    await add()
    pressFind()
    field('shell').focus()
    expect(field('shell')).toHaveFocus()
    pressFind()
    expect(screen.getByRole('searchbox', { name: 'Find in terminal' })).toHaveFocus()
  })

  it('adds the output of a shell that failed to the chat', async () => {
    render(<Panel />)
    await add()
    stub.emit({ type: 'output', id: 't1', text: 'build failed\r\n' })
    await waitFor(() => expect(stub.api.shown).toHaveBeenCalled())
    stub.emit({ type: 'exit', id: 't1', code: 3 })
    fireEvent.keyDown(field('shell'), { key: 'F', code: 'KeyF', keyCode: 70, ctrlKey: true, shiftKey: true })
    await user.type(screen.getByRole('searchbox', { name: 'Find in terminal' }), 'failed')
    await user.click(await screen.findByRole('button', { name: 'Add to chat' }))
    expect(onAddToChat).toHaveBeenCalledExactlyOnceWith('failed')
    expect(screen.getByRole('button', { name: 'Start again' })).toBeInTheDocument()
  })

  it('keeps the terminals of a lost project, also one that was still starting', async () => {
    const { rerender } = render(<Panel />)
    await add()
    let answer: (start: { ok: true; id: string }) => void = () => undefined
    stub.api.open.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    await add()
    rerender(<Panel root={null} lost />)
    answer({ ok: true, id: 'late' })
    await waitFor(() => expect(names()).toEqual(['shell', 'shell 2']))
    stub.emit({ type: 'exit', id: 'late', code: 3 })
    expect(screen.getByRole('button', { name: 'Start again' })).toBeDisabled()

    rerender(<Panel />)
    expect(names()).toEqual(['shell', 'shell 2, ended'])
    expect(screen.getByRole('button', { name: 'Start again' })).toBeEnabled()
    expect(stub.api.close).not.toHaveBeenCalled()
  })

  it.each([
    ['is closed', null],
    ['makes place for another one', '/tmp/other']
  ])('ends the terminals of a lost project once it %s', async (_what, next) => {
    const { rerender } = render(<Panel />)
    await add()
    rerender(<Panel root={null} lost />)
    expect(names()).toEqual(['shell'])
    rerender(<Panel root={next} />)
    expect(screen.queryByRole('list', { name: 'Terminals' })).not.toBeInTheDocument()
    expect(stub.api.close).toHaveBeenCalledExactlyOnceWith('t1', true)
  })

  it('has no terminals of another project, also not one that was still starting', async () => {
    const { rerender } = render(<Panel />)
    await add()
    let answer: (start: { ok: true; id: string }) => void = () => undefined
    stub.api.open.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    await add()
    rerender(<Panel root="/tmp/other" />)
    expect(screen.queryByRole('list', { name: 'Terminals' })).not.toBeInTheDocument()
    answer({ ok: true, id: 'late' })
    await waitFor(() => expect(stub.api.close).toHaveBeenLastCalledWith('late', true))
    expect(screen.queryByRole('list', { name: 'Terminals' })).not.toBeInTheDocument()
  })
})
