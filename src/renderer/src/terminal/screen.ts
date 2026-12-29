import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal, type ITheme } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import {
  MAX_CELLS,
  MAX_TERMINAL_INPUT,
  TERMINAL_SCROLLBACK,
  webLink,
  type TerminalSize
} from '../../../shared/terminal'
import { TERMINAL_COLORS, terminalColors, type Theme } from '../../../shared/themes'
import { keyOwner } from './keys'

export type FindResult = { at: number; count: number }

export type ScreenEvents = {
  onInput: (text: string) => void
  /** Input that is not text, with one byte in each character. The older reports of the mouse are sent like this. */
  onBinary: (bytes: string) => void
  onSize: (size: TerminalSize) => void
  /** The person clicked a link with Ctrl or Cmd. Only http and https get here. */
  onLink: (url: string) => void
  /** Several lines were pasted, and the program would run each one as a command. */
  onAskPaste: (text: string) => void
  onSelection: (selected: boolean) => void
  onFind: () => void
  onFound: (result: FindResult) => void
  /** Asks the window to paste, which comes back as a paste event. */
  requestPaste: () => void
}

/** One terminal as it is drawn. It lives on while nothing shows it, so hiding the panel loses no output. */
export type TerminalScreen = {
  attach: (element: HTMLElement) => void
  /** `done` runs when the text is on screen. */
  write: (text: string, done: () => void) => void
  /** Takes the size of the element around it, when that is on screen. */
  fit: () => void
  focus: () => void
  /** Types a pasted text without asking. */
  paste: (text: string) => void
  selection: () => string
  copy: () => void
  find: (text: string, direction: 'next' | 'previous' | 'typing') => void
  endFind: () => void
  /** Takes the colors of the theme, and the font that the page has now. */
  setTheme: (theme: Theme) => void
  setScreenReader: (used: boolean) => void
  dispose: () => void
}

function pageFont(): string {
  return getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim() || 'monospace'
}

function xtermTheme(theme: Theme): ITheme {
  const { colors } = theme
  const ansi = terminalColors(theme)
  const named = TERMINAL_COLORS.map((name) => [name.charAt(4).toLowerCase() + name.slice(5), ansi[name]])
  return {
    ...Object.fromEntries(named),
    background: colors['panel.background'],
    foreground: colors.text,
    cursor: colors.text,
    cursorAccent: colors['panel.background'],
    selectionBackground: colors.border
  }
}

function findOptions({ colors }: Theme): ISearchOptions {
  return {
    decorations: {
      matchBackground: colors['raised.background'],
      matchBorder: colors.needsYou,
      matchOverviewRuler: colors.needsYou,
      activeMatchBackground: colors.needsYou,
      activeMatchColorOverviewRuler: colors.needsYou
    }
  }
}

/** Whether a shell would run more than one command. The line break at the end of a copied line does not count. */
export function hasSeveralLines(text: string): boolean {
  return /[\r\n]/.test(text.replace(/\r?\n$/, ''))
}

/** Without escape characters, a copied text cannot end the paste early and go on as if it was typed. */
export function safePaste(text: string): string {
  return text.replace(/[\x1b\x9b]/g, '')
}

export function createScreen(options: {
  platform: string
  theme: Theme
  size: TerminalSize
  screenReader: boolean
  events: ScreenEvents
}): TerminalScreen {
  const { platform, size, screenReader, events } = options
  let { theme } = options
  let element: HTMLElement | null = null
  const linkKey = platform === 'darwin' ? 'Cmd' : 'Ctrl'
  const link = {
    activate: (event: MouseEvent, text: string): void => {
      const url = (platform === 'darwin' ? event.metaKey : event.ctrlKey) ? webLink(text) : null
      if (url !== null) {
        events.onLink(url)
      }
    },
    // The text of a link can say something else than its address, so the address is shown.
    hover: (_event: MouseEvent, text: string): void => {
      if (element && webLink(text) !== null) {
        element.title = `${text}\n${linkKey}+click to open`
      }
    },
    leave: (): void => element?.removeAttribute('title')
  }
  const terminal = new Terminal({
    ...size,
    // The marks of the search need it.
    allowProposedApi: true,
    fontFamily: pageFont(),
    fontSize: 12,
    fontWeightBold: 600,
    lineHeight: 1.35,
    scrollback: TERMINAL_SCROLLBACK,
    minimumContrastRatio: 4.5,
    // Keeps the visible lines as text next to the drawn ones, and announces new output. With it, xterm drops text that
    // comes without a key, such as from the emoji panel or dictation, so it is on only for a screen reader.
    screenReaderMode: screenReader,
    linkHandler: link,
    theme: xtermTheme(theme)
  })
  const fitter = new FitAddon()
  const search = new SearchAddon()
  terminal.loadAddon(fitter)
  terminal.loadAddon(search)
  terminal.loadAddon(new WebLinksAddon(link.activate, { hover: link.hover, leave: link.leave }))

  const copy = (): void => {
    const text = terminal.getSelection()
    if (text) {
      void navigator.clipboard.writeText(text).catch(() => undefined)
    }
  }

  terminal.attachCustomKeyEventHandler((event) => {
    const owner = keyOwner(event, { platform, selected: terminal.hasSelection() })
    if (owner === 'shell') {
      return true
    }
    // This also gets the key press and the key up, which must not do it again.
    if (owner !== 'app') {
      event.preventDefault()
      event.stopPropagation()
      if (event.type === 'keydown' && !(event.repeat && owner !== 'paste')) {
        if (owner === 'copy') {
          copy()
        } else if (owner === 'paste') {
          events.requestPaste()
        } else {
          events.onFind()
        }
      }
    }
    return false
  })
  terminal.onData((text) => {
    let start = 0
    while (start < text.length) {
      let end = start + MAX_TERMINAL_INPUT
      // An emoji is two characters here, and half of one cannot be sent.
      if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) {
        end -= 1
      }
      events.onInput(text.slice(start, end))
      start = end
    }
  })
  terminal.onBinary(events.onBinary)
  terminal.onResize(({ cols, rows }) => events.onSize({ cols, rows }))
  terminal.onSelectionChange(() => events.onSelection(terminal.hasSelection()))
  search.onDidChangeResults(({ resultIndex, resultCount }) => events.onFound({ at: resultIndex, count: resultCount }))

  const onKeyDown = (event: KeyboardEvent): void => {
    // For a screen reader, xterm lets plain keys through. The shortcuts of the window must not take them.
    if (keyOwner(event, { platform, selected: terminal.hasSelection() }) !== 'app') {
      event.stopPropagation()
    }
  }
  const onPaste = (event: ClipboardEvent): void => {
    event.preventDefault()
    event.stopPropagation()
    const text = safePaste(event.clipboardData?.getData('text/plain') ?? '')
    if (text && hasSeveralLines(text) && !terminal.modes.bracketedPasteMode) {
      events.onAskPaste(text)
    } else if (text) {
      terminal.paste(text)
    }
  }

  const fit = (): void => {
    const wanted = element && element.clientWidth > 0 && element.clientHeight > 0 ? fitter.proposeDimensions() : undefined
    if (wanted && Number.isFinite(wanted.cols) && Number.isFinite(wanted.rows)) {
      // The main process refuses a larger size.
      terminal.resize(Math.min(wanted.cols, MAX_CELLS), Math.min(wanted.rows, MAX_CELLS))
    }
  }

  return {
    attach: (next) => {
      if (element) {
        return
      }
      element = next
      next.addEventListener('keydown', onKeyDown)
      next.addEventListener('paste', onPaste, true)
      terminal.open(next)
    },
    write: (text, done) => terminal.write(text, done),
    fit,
    focus: () => terminal.focus(),
    paste: (text) => terminal.paste(text),
    selection: () => terminal.getSelection(),
    copy,
    find: (text, direction) => {
      if (direction === 'previous') {
        search.findPrevious(text, findOptions(theme))
      } else {
        search.findNext(text, { ...findOptions(theme), incremental: direction === 'typing' })
      }
    },
    endFind: () => search.clearDecorations(),
    setTheme: (next) => {
      theme = next
      terminal.options.theme = xtermTheme(next)
      const font = pageFont()
      if (font !== terminal.options.fontFamily) {
        terminal.options.fontFamily = font
        // Other letters have another width, so another number of them fits.
        fit()
      }
    },
    setScreenReader: (used) => {
      terminal.options.screenReaderMode = used
    },
    dispose: () => {
      element?.removeEventListener('keydown', onKeyDown)
      element?.removeEventListener('paste', onPaste, true)
      terminal.dispose()
    }
  }
}
