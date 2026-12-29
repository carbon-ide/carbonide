import { fireEvent } from '@testing-library/react'
import { FitAddon } from '@xterm/addon-fit'
import { afterEach, beforeEach, describe, expect, it, vi, type Mocked } from 'vitest'
import { DEFAULT_TERMINAL_SIZE, isTerminalSize, MAX_TERMINAL_INPUT } from '../../../shared/terminal'
import { CARBONIDE_DARK, CARBONIDE_LIGHT } from '../../../shared/themes'
import { createScreen, hasSeveralLines, safePaste, type ScreenEvents, type TerminalScreen } from './screen'
import { stubDisplay } from './terminal.fixtures'

/** What xterm was made with, because the links have no place on a page without a layout. */
const made = vi.hoisted(() => ({
  options: [] as Array<Record<string, unknown>>,
  terminals: [] as Array<{
    options: { fontFamily?: string; theme?: { background?: string } }
    resize: (cols: number, rows: number) => void
  }>
}))
vi.mock('@xterm/xterm', async (original) => {
  const module = await original<typeof import('@xterm/xterm')>()
  return {
    ...module,
    Terminal: class extends module.Terminal {
      constructor(options: ConstructorParameters<typeof module.Terminal>[0]) {
        super(options)
        made.options.push(options as Record<string, unknown>)
        made.terminals.push(this)
      }
    }
  }
})

const writeText = vi.fn(async (_text: string) => undefined)
let screen: TerminalScreen
let events: Mocked<ScreenEvents>
let element: HTMLElement

function open(platform = 'linux'): void {
  events = {
    onInput: vi.fn(),
    onBinary: vi.fn(),
    onSize: vi.fn(),
    onLink: vi.fn(),
    onAskPaste: vi.fn(),
    onSelection: vi.fn(),
    onFind: vi.fn(),
    onFound: vi.fn(),
    requestPaste: vi.fn()
  }
  element = document.body.appendChild(document.createElement('div'))
  screen = createScreen({ platform, theme: CARBONIDE_DARK, size: DEFAULT_TERMINAL_SIZE, screenReader: false, events })
  screen.attach(element)
}

const write = (text: string): Promise<void> => new Promise((done) => screen.write(text, done))
/** xterm reads some text from its field only after the event. */
const timersOfXterm = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))
const field = (): HTMLTextAreaElement => element.querySelector('textarea') as HTMLTextAreaElement
const paste = (text: string): boolean => fireEvent.paste(field(), { clipboardData: { getData: () => text } })

beforeEach(() => {
  stubDisplay()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  open()
})

afterEach(() => {
  screen.dispose()
  element.remove()
  made.options.length = made.terminals.length = 0
  document.documentElement.removeAttribute('style')
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('terminal screen', () => {
  it('sends the keys of the shell, and does not let the window see them', () => {
    const onWindow = vi.fn()
    window.addEventListener('keydown', onWindow)
    fireEvent.keyDown(field(), { key: 'c', code: 'KeyC', keyCode: 67, ctrlKey: true })
    fireEvent.keyDown(field(), { key: 'Escape', code: 'Escape', keyCode: 27 })
    fireEvent.keyDown(field(), { key: 'b', code: 'KeyB', keyCode: 66, ctrlKey: true })
    expect(events.onInput.mock.calls).toEqual([['\x03'], ['\x1b'], ['\x02']])
    expect(onWindow).not.toHaveBeenCalled()

    fireEvent.keyDown(field(), { key: '`', code: 'Backquote', keyCode: 192, ctrlKey: true })
    window.removeEventListener('keydown', onWindow)
    expect(onWindow).toHaveBeenCalledOnce()
    expect(events.onInput).toHaveBeenCalledTimes(3)
  })

  it('sends text that comes without a key once, as from the emoji panel and dictation', async () => {
    for (const text of ['😀', 'list all files']) {
      events.onInput.mockClear()
      field().value += text
      fireEvent(field(), new InputEvent('input', { data: text, inputType: 'insertText', bubbles: true, composed: true }))
      await timersOfXterm()
      expect(events.onInput.mock.calls).toEqual([[text]])
    }
  })

  it('sends composed text once', async () => {
    const text = '你好'
    fireEvent.compositionStart(field())
    fireEvent.keyDown(field(), { key: 'Process', code: 'KeyN', keyCode: 229 })
    fireEvent.compositionUpdate(field(), { data: text })
    field().value += text
    const inserted = { data: text, inputType: 'insertCompositionText', bubbles: true, composed: true }
    fireEvent(field(), new InputEvent('input', inserted))
    await timersOfXterm()
    expect(events.onInput).not.toHaveBeenCalled()
    fireEvent.compositionEnd(field(), { data: text })
    await timersOfXterm()
    expect(events.onInput.mock.calls).toEqual([[text]])
  })

  it('asks before several lines are pasted,unless the program takes them as one text', async () => {
    paste('ls')
    expect(events.onInput).toHaveBeenLastCalledWith('ls')
    paste('make\nrm -r build\n')
    expect(events.onAskPaste).toHaveBeenCalledExactlyOnceWith('make\nrm -r build\n')
    expect(events.onInput).toHaveBeenCalledOnce()

    await write('\x1b[?2004h')
    paste('make\nrm -r build')
    expect(events.onAskPaste).toHaveBeenCalledOnce()
    expect(events.onInput).toHaveBeenLastCalledWith('\x1b[200~make\rrm -r build\x1b[201~')
  })

  it('does not let a pasted text end the paste by itself', async () => {
    await write('\x1b[?2004h')
    paste('echo\x1b[201~\nrm -r build')
    expect(events.onInput).toHaveBeenLastCalledWith('\x1b[200~echo[201~\rrm -r build\x1b[201~')
    expect(safePaste('a\x1b\x9bb')).toBe('ab')
    expect(hasSeveralLines('one\n')).toBe(false)
    expect(hasSeveralLines('one\ntwo')).toBe(true)
    expect(hasSeveralLines('one\rtwo')).toBe(true)
  })

  it('sends a long paste in parts that the main process takes', () => {
    screen.paste('x'.repeat(MAX_TERMINAL_INPUT + 5))
    expect(events.onInput.mock.calls.map(([text]) => text.length)).toEqual([MAX_TERMINAL_INPUT, 5])
  })

  it('does not split an emoji between two parts of a long paste', () => {
    const text = `${'x'.repeat(MAX_TERMINAL_INPUT - 1)}😀y`
    screen.paste(text)
    const parts = events.onInput.mock.calls.map(([part]) => part)
    expect(parts.map((part) => part.length)).toEqual([MAX_TERMINAL_INPUT - 1, 3])
    expect(parts.join('')).toBe(text)
  })

  it('never takes a size that the main process refuses', () => {
    const wanted = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 1400, rows: 30 })
    Object.defineProperties(element, { clientWidth: { value: 9000 }, clientHeight: { value: 500 } })
    screen.fit()
    wanted.mockRestore()
    expect(events.onSize).toHaveBeenCalledExactlyOnceWith({ cols: 1000, rows: 30 })
    expect(isTerminalSize(events.onSize.mock.lastCall?.[0])).toBe(true)
  })

  it('takes the colors of another theme and the font that the page has by then', () => {
    document.documentElement.style.setProperty('--font-ui', 'Hack, monospace')
    screen.setTheme(CARBONIDE_LIGHT)
    const options = made.terminals.at(-1)?.options
    expect(options?.fontFamily).toBe('Hack, monospace')
    expect(options?.theme?.background).toBe(CARBONIDE_LIGHT.colors['panel.background'])
  })

  it('has keys for paste and search', () => {
    fireEvent.keyDown(field(), { key: 'V', code: 'KeyV', keyCode: 86, ctrlKey: true, shiftKey: true })
    fireEvent.keyDown(field(), { key: 'F', code: 'KeyF', keyCode: 70, ctrlKey: true, shiftKey: true })
    expect(events.requestPaste).toHaveBeenCalledOnce()
    expect(events.onFind).toHaveBeenCalledOnce()
    expect(events.onInput).not.toHaveBeenCalled()
  })

  it('sends a click as raw bytes to a program that only knows the older reports of the mouse', async () => {
    // The page of a test has no layout, so only the place of the click is made up.
    const { _core: core } = made.terminals.at(-1) as unknown as {
      _core: { _mouseService: { getMouseReportCoords: () => object } }
    }
    vi.spyOn(core._mouseService, 'getMouseReportCoords').mockReturnValue({ col: 149, row: 1, x: 1490, y: 20 })
    await write('\x1b[?1000h')
    made.terminals.at(-1)?.resize(200, 24)
    fireEvent.mouseDown(element.querySelector('.xterm') as HTMLElement, { button: 0, buttons: 1 })
    expect(events.onBinary).toHaveBeenCalledExactlyOnceWith(`\x1b[M ${String.fromCharCode(150 + 32)}"`)
    expect(events.onInput).not.toHaveBeenCalled()
  })

  it('finds text, copies it, and says when something is selected', async () => {
    await write('one two\r\nthree two\r\n')
    screen.find('two', 'next')
    expect(screen.selection()).toBe('two')
    expect(events.onSelection).toHaveBeenLastCalledWith(true)
    fireEvent.keyDown(field(), { key: 'C', code: 'KeyC', keyCode: 67, ctrlKey: true, shiftKey: true })
    expect(writeText).toHaveBeenCalledExactlyOnceWith('two')
  })

  it('does not let a program write to the clipboard or answer with its own text', async () => {
    await write('\x1b]52;c;cm0gLXJmIC8=\x07')
    await write('\x1b]0;rm -r build\x07\x1b[21t')
    expect(writeText).not.toHaveBeenCalled()
    expect(events.onInput).not.toHaveBeenCalled()
  })

  it.each([
    ['linux', { ctrlKey: true }, { metaKey: true }],
    ['darwin', { metaKey: true }, { ctrlKey: true }]
  ])('opens only web links, and only with the key for it on %s', (platform, withKey, otherKey) => {
    open(platform)
    const link = made.options.at(-1)?.linkHandler as { activate: (event: MouseEvent, text: string) => void }
    const click = (keys: MouseEventInit, text: string): void => link.activate(new MouseEvent('click', keys), text)
    click({}, 'https://example.com')
    click(otherKey, 'https://example.com')
    for (const address of ['file:///etc/passwd', 'javascript:alert(1)', 'vscode://file/x', 'ssh://host', 'nothing']) {
      click(withKey, address)
    }
    expect(events.onLink).not.toHaveBeenCalled()
    click(withKey, 'https://example.com/a')
    expect(events.onLink).toHaveBeenCalledExactlyOnceWith('https://example.com/a')
  })
})
