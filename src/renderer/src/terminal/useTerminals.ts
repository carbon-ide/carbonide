import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { CarbonideApi } from '../../../shared/ipc'
import { DEFAULT_TERMINAL_SIZE, type TerminalEvent, type TerminalStart } from '../../../shared/terminal'
import type { Theme } from '../../../shared/themes'
import { matchesShortcut, PALETTE_SHORTCUT } from '../shell/commands'
import { isInTerminal, keyOwner, mayTakeKeyboard } from './keys'
import { createScreen, type FindResult, type TerminalScreen } from './screen'

export type TerminalEntry = {
  id: string
  /** Counts the terminals that have no name, so each one is called something else. */
  number: number
  /** The name that the person gave. */
  name: string | null
  /** What runs in the shell now. */
  program: string | null
  /** The exit code of a shell that failed. One that ended normally is not in the list any more. */
  ended: number | null
  selected: boolean
  screen: TerminalScreen
}

export type OpenTerminals = {
  root: string | null
  entries: TerminalEntry[]
  active: TerminalEntry | null
  starting: boolean
  /** Why the last terminal did not start. */
  problem: string | null
  dismissProblem: () => void
  /** Starts a shell, in the place of an ended one if that is given. */
  start: (replaces?: TerminalEntry) => void
  select: (id: string) => void
  rename: (id: string, name: string) => void
  /** Asks first while a program runs. */
  close: (id: string) => void
  /** The terminal that is only closed after a yes, with what runs in it. */
  closing: { id: string; programs: string[] } | null
  answerClose: (yes: boolean) => void
  /** Several lines that are only pasted after a yes. */
  pasting: { id: string; text: string } | null
  answerPaste: (yes: boolean) => void
  finding: boolean
  setFinding: (finding: boolean) => void
  /** Goes up each time the search should get the keyboard. */
  findAsked: number
  found: FindResult | null
  /** Goes up each time the terminal should get the keyboard. */
  focusAsked: number
  /** Goes to the terminal, and starts one if there is none. */
  show: () => void
  /** Call it when Paste is chosen in a menu, so a new terminal under that menu can take the text. */
  notePaste: () => void
}

export function terminalName({ name, program, number }: Pick<TerminalEntry, 'name' | 'program' | 'number'>): string {
  return name ?? program ?? (number === 1 ? 'shell' : `shell ${number}`)
}

function freeNumber(entries: TerminalEntry[]): number {
  let number = 1
  while (entries.some((entry) => entry.number === number)) {
    number += 1
  }
  return number
}

/** Pressed alone, these type nothing. Alt and Cmd are also the start of a switch to another window. */
const MODIFIERS = new Set(['Alt', 'AltGraph', 'Control', 'Meta', 'Shift'])

/** What the person can go on typing in. A radio button and a checkbox take no text. */
const TAKES_TEXT =
  'input:not([type="radio"]):not([type="checkbox"]), textarea, select, iframe, [contenteditable]:not([contenteditable="false"])'

/** A dialog and a menu only borrow the keyboard: they give it back when they close. */
const isInOverlay = (focused: Element | null): boolean =>
  focused?.closest('[aria-modal="true"], [role="menubar"]') != null

/**
 * Runs once no dialog or menu is open any more. What gets the keyboard back can be hidden by then and cannot take it,
 * and that sends no event.
 */
function afterOverlay(run: () => void): void {
  const observer = new MutationObserver(() => {
    if (!document.querySelector('[aria-modal="true"], [role="menu"]')) {
      observer.disconnect()
      run()
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })
}

const NOT_STARTED ='The terminal could not be started.'

/** The terminals of the open project. `notice` gets the reason when one could not be closed. */
export function useTerminals(
  api: CarbonideApi | undefined,
  root: string | null,
  /** Without a `root`: the project went away by itself, as when the host failed, and nobody closed it. */
  lost: boolean,
  theme: Theme,
  /** The person asked for a terminal that a screen reader can read. */
  screenReaderAsked: boolean,
  notice: (text: string) => void
): OpenTerminals {
  /** The project that the terminals in the list belong to. */
  const [lastHome, setLastHome] = useState(root)
  const home = root ?? (lost ? lastHome : null)
  if (home !== lastHome) {
    setLastHome(home)
  }
  const [entries, setEntries] = useState<TerminalEntry[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [closing, setClosing] = useState<OpenTerminals['closing']>(null)
  const [pasting, setPasting] = useState<OpenTerminals['pasting']>(null)
  const [finding, showFind] = useState(false)
  const [findAsked, setFindAsked] = useState(0)
  const setFinding = useCallback((next: boolean): void => {
    showFind(next)
    if (next) {
      setFindAsked((count) => count + 1)
    }
  }, [])
  const [found, setFound] = useState<FindResult | null>(null)
  const [focusAsked, setFocusAsked] = useState(0)
  /** The same as the state, for answers that arrive before the next render. */
  const current = useRef<TerminalEntry[]>([])
  const [screenReaderFound, setScreenReaderFound] = useState(false)
  const screenReader = screenReaderAsked || screenReaderFound
  const latest = useRef({ home, theme, screenReader, activeId, pasting })
  latest.current = { home, theme, screenReader, activeId, pasting }
  const isStarting = useRef(false)
  /** The person went on in another field since they last asked for a new terminal. */
  const wentElsewhere = useRef(false)
  /** The person used a dialog or a menu since then, so a command in it can have moved the keyboard. */
  const usedOverlay = useRef(false)
  /** The terminals that the person typed in since they last asked for a new one. */
  const typedIn = useRef(new Set<string>())
  /** What had the keyboard when the person last asked for a new terminal. */
  const askedFrom = useRef<Element | null>(null)
  /** What the person used last since then, also while a dialog or a menu has the keyboard now. */
  const lastField = useRef<Element | null>(null)
  /**
   * The button that the person clicked last since then, or what that click gave the keyboard to, as the tab of a file.
   * Without a key there, it does not need the keyboard.
   */
  const clicked = useRef<Element | null>(null)
  /** That click is the last thing that the person did, so it is what moves the keyboard next, and not a command. */
  const clickedLast = useRef(false)
  /** Paste was chosen in the menu over a new terminal. The text arrives once the menu is gone. */
  const pasteChosen = useRef(false)
  /** What arrived for a terminal before the answer that names it. */
  const early = useRef<TerminalEvent[]>([])
  const size = useRef(DEFAULT_TERMINAL_SIZE)
  const terminal = api?.terminal

  const change = useCallback((next: (entries: TerminalEntry[]) => TerminalEntry[]): void => {
    current.current = next(current.current)
    setEntries(current.current)
  }, [])

  const update = useCallback(
    (id: string, fields: Partial<TerminalEntry>): void =>
      change((all) => all.map((entry) => (entry.id === id ? { ...entry, ...fields } : entry))),
    [change]
  )

  const askFocus = useCallback((): void => setFocusAsked((count) => count + 1), [])

  const remove = useCallback(
    (id: string): void => {
      const at = current.current.findIndex((entry) => entry.id === id)
      if (at < 0) {
        return
      }
      const hadKeyboard = isInTerminal(document.activeElement)
      current.current[at]?.screen.dispose()
      change((all) => all.filter((entry) => entry.id !== id))
      const next = current.current[at] ?? current.current.at(-1)
      setActiveId((active) => (active === id ? (next?.id ?? null) : active))
      if (hadKeyboard && next) {
        askFocus()
      }
      setClosing((asked) => (asked?.id === id ? null : asked))
      setPasting((asked) => (asked?.id === id ? null : asked))
      if (current.current.length === 0) {
        setFinding(false)
      }
    },
    [askFocus, change]
  )

  const take = useCallback(
    (event: TerminalEvent): void => {
      const entry = current.current.find(({ id }) => id === event.id)
      if (!entry) {
        if (isStarting.current) {
          early.current.push(event)
        }
      } else if (event.type === 'output') {
        const { length } = event.text
        entry.screen.write(event.text, () => void terminal?.shown(event.id, length))
      } else if (event.type === 'program') {
        update(event.id, { program: event.program })
      } else if (event.code === 0) {
        remove(event.id)
      } else {
        update(event.id, { ended: event.code, program: null })
      }
    },
    [remove, terminal, update]
  )

  useEffect(() => terminal?.onEvent(take), [take, terminal])

  useEffect(() => {
    if (!terminal) {
      return
    }
    // A change that arrives before the first answer is newer than it.
    let answered = false
    const stop = terminal.onScreenReader((used) => {
      answered = true
      setScreenReaderFound(used)
    })
    void terminal
      .screenReader()
      .then((used) => {
        if (!answered) {
          setScreenReaderFound(used)
        }
      })
      .catch(() => undefined)
    return () => {
      answered = true
      stop()
    }
  }, [terminal])

  // Another project has terminals of its own. The main process asked and ended these when it opened or this one closed.
  // A lost project keeps its terminals, because nobody was asked.
  useEffect(
    () => () => {
      current.current.forEach(({ id, screen }) => {
        // No shell may go on without a place in the list, also when the main process did not end it.
        void terminal?.close(id, true).catch(() => undefined)
        screen.dispose()
      })
      change(() => [])
      setActiveId(null)
      setProblem(null)
      setClosing(null)
      setPasting(null)
      setFinding(false)
    },
    [change, home, terminal]
  )

  useEffect(() => current.current.forEach(({ screen }) => screen.setTheme(theme)), [theme])
  useEffect(() => current.current.forEach(({ screen }) => screen.setScreenReader(screenReader)), [screenReader])

  const start = useCallback(
    (replaces?: TerminalEntry): void => {
      // Asking again during a start also asks for the keyboard again.
      wentElsewhere.current = false
      usedOverlay.current = false
      typedIn.current.clear()
      askedFrom.current = document.activeElement
      lastField.current = document.activeElement
      clicked.current = null
      clickedLast.current = false
      if (!api || root === null || isStarting.current) {
        return
      }
      isStarting.current = true
      setStarting(true)
      setProblem(null)
      // The start can wait for a full read, and the person can be typing somewhere else by then.
      const onKey = (event: KeyboardEvent): void => {
        const { key, target, repeat } = event
        // A key that is still held down can be the one that asked for the terminal.
        if (repeat || MODIFIERS.has(key)) {
          return
        }
        clickedLast.current = false
        if (isInTerminal(target)) {
          const shown = current.current.find((entry) => entry.id === latest.current.activeId)
          const owner = keyOwner(event, { platform: api.platform, selected: shown?.selected ?? false })
          // Copy, Find and the keys of the window type nothing. Cmd+V does, although the system menu gets it.
          if (shown && (owner === 'shell' || owner === 'paste' || (event.metaKey && key.toLowerCase() === 'v'))) {
            typedIn.current.add(shown.id)
          }
        } else if (target instanceof Element && isInOverlay(target)) {
          usedOverlay.current = true
        } else if (target instanceof Element) {
          // A dialog that opens next gives the keyboard back here, also to a file or the map, and not to the terminal.
          lastField.current = target
          // The key of the palette works from anywhere, so it only counts in a field, where the person goes on typing.
          const opensPalette =
            !target.matches(TAKES_TEXT) && matchesShortcut(event, PALETTE_SHORTCUT, api.platform === 'darwin')
          if (!mayTakeKeyboard(target) && !opensPalette) {
            wentElsewhere.current = true
          }
        }
      }
      const onPress = ({ target }: MouseEvent): void => {
        if (!(target instanceof Element)) {
          return
        }
        const field = target.closest(TAKES_TEXT)
        if (isInOverlay(target)) {
          usedOverlay.current = true
          clickedLast.current = false
          // After a click on the map nothing has the keyboard, so the menu that opens now gives it back to nothing. A
          // change from one open menu to the next also comes from nothing, but without a press.
          if (target.closest('[role="menubar"]') && document.activeElement === document.body) {
            lastField.current = null
          }
          return
        }
        // A click inside what already has the keyboard, as on another line of a file, sends no focus event. A press
        // that leaves the keyboard elsewhere, as on a scroll bar, a button of the window or an option of a select, keeps
        // the earlier click. Without the keyboard anywhere, as when the press closed a menu, that click is over.
        // The buttons of the window also work over a dialog and leave the keyboard in it. A button that takes the
        // keyboard sends a focus event.
        const focused = document.activeElement
        const leavesOverlay = isInOverlay(focused) && !target.closest('button')
        if (focused === document.body || leavesOverlay) {
          clicked.current = null
        } else if (focused?.contains(target)) {
          clicked.current = focused
        }
        clickedLast.current = true
        if (field && !mayTakeKeyboard(field)) {
          wentElsewhere.current = true
        }
      }
      const onFocus = ({ target, relatedTarget: from }: FocusEvent): void => {
        if (!(target instanceof Element)) {
          return
        }
        if (isInOverlay(target)) {
          // Without an element before it, a browser has null here, and jsdom the body.
          const hadKeyboard = from instanceof Element && from !== document.body && !isInOverlay(from)
          // A menu gives the keyboard back here, also to a file that was only clicked.
          if (hadKeyboard && target.closest('[role="menubar"]')) {
            lastField.current = from
          }
          return
        }
        // A click can move the keyboard on, as from a changed file to its card. A dialog or a menu that closes gives it back
        // to the same element, and a command in it can move it to another one.
        if (target !== clicked.current) {
          clicked.current = clickedLast.current ? target : null
        }
        // The buttons of the search count as using it too.
        if (isInTerminal(target) || target.closest('.terminal-find') || target.matches(TAKES_TEXT)) {
          lastField.current = target
        }
      }
      // A click on the map takes the keyboard away. When the window goes to the back, the element stays the active one.
      const onBlur = ({ target, relatedTarget }: FocusEvent): void => {
        const isGone = relatedTarget === null && target !== document.activeElement
        if (isGone && target instanceof Element && !isInOverlay(target)) {
          clicked.current = null
        }
      }
      // When the person comes back to the window, what had the keyboard gets a focus event again, and not from a click.
      const onLeave = (): void => {
        clickedLast.current = false
      }
      window.addEventListener('keydown', onKey, true)
      window.addEventListener('mousedown', onPress, true)
      window.addEventListener('focusin', onFocus, true)
      window.addEventListener('focusout', onBlur, true)
      window.addEventListener('blur', onLeave)
      /** The person is busy in the terminal on screen: they type in it, search it, or are asked about a paste in it. */
      const usesOther = (): boolean => {
        const { activeId: shownId, pasting: asked } = latest.current
        if (shownId === null || shownId === replaces?.id) {
          return false
        }
        // What is under a dialog or a menu has to stay on screen to get the keyboard back.
        const focused = isInOverlay(document.activeElement) ? lastField.current : document.activeElement
        const runs = current.current.some((entry) => entry.id === shownId && entry.ended === null)
        // The search can also have had the keyboard before, and then only typing in it counts.
        const searches =
          focused?.closest('.terminal-find') != null && (wentElsewhere.current || focused !== askedFrom.current)
        const types = typedIn.current.has(shownId) && isInTerminal(focused)
        return asked !== null || searches || (types && runs)
      }
      /** A button that asked for the terminal or was clicked, and not one that a command moved the keyboard to. */
      const isIdleButton = (now: Element | null): boolean =>
        now instanceof HTMLButtonElement && (now === askedFrom.current || now === clicked.current)
      const add = (started: TerminalStart): void => {
        if (latest.current.home !== root) {
          if (started.ok) {
            void api.terminal.close(started.id, true)
          }
          return
        }
        if (!started.ok) {
          // The message takes the place of the terminal on screen, so it must not hide one that the person uses.
          if (usesOther()) {
            notice(`The new terminal did not start. ${started.error}`)
          } else {
            setProblem(started.error)
          }
          return
        }
        const { id } = started
        const screen = createScreen({
          platform: api.platform,
          theme: latest.current.theme,
          size: size.current,
          screenReader: latest.current.screenReader,
          events: {
            onInput: (text) => void api.terminal.write(id, text),
            onBinary: (bytes) => void api.terminal.writeBinary(id, bytes),
            onSize: (next) => {
              size.current = next
              void api.terminal.resize(id, next)
            },
            onLink: (url) => void api.terminal.openLink(url),
            onAskPaste: (text) => setPasting({ id, text }),
            onSelection: (selected) => update(id, { selected }),
            onFind: () => setFinding(true),
            onFound: setFound,
            requestPaste: () => void api.frame.edit('paste')
          }
        })
        const fresh = { id, program: null, ended: null, selected: false, screen }
        if (replaces && current.current.some((entry) => entry.id === replaces.id)) {
          replaces.screen.dispose()
          change((all) => all.map((entry) => (entry.id === replaces.id ? { ...entry, ...fresh } : entry)))
        } else {
          change((all) => [...all, { ...fresh, number: freeNumber(all), name: null }])
        }
        // The rest of a command or a password must not go to the new shell. Hiding a terminal also takes its keyboard, so
        // the one that the person uses stays on screen, unless its shell has ended or the new one takes its place.
        if (!usesOther()) {
          setActiveId(id)
          const focused = document.activeElement
          // A button can have moved the keyboard to a field, and the keys of an agent's page do not reach this window.
          // A command of a menu or the palette can have moved it to a list too.
          const moved =
            focused !== askedFrom.current &&
            (focused?.matches(TAKES_TEXT) || (usedOverlay.current && focused !== clicked.current))
          const takesKeyboard = mayTakeKeyboard(focused) || !(wentElsewhere.current || moved || isInOverlay(focused))
          if (takesKeyboard) {
            askFocus()
          }
          if (isInOverlay(focused)) {
            pasteChosen.current = false
            afterOverlay(() => {
              const now = document.activeElement
              // A chosen command works on what got the keyboard back, or moved the keyboard itself. A button that only
              // got it back needs neither, unless the person went on with the keys there, as in the file tree.
              const isFree = mayTakeKeyboard(now) || (!wentElsewhere.current && isIdleButton(now))
              // With the keyboard, the terminal would also take the selected text away from Copy.
              const hasSelection = document.getSelection()?.isCollapsed === false
              // Only a field can take a paste. From anywhere else, as from the conversation, it is for the new terminal.
              const takes = pasteChosen.current ? isFree || !now?.matches(TAKES_TEXT) : isFree && !hasSelection
              // Another terminal can have come to the front in the meantime, or this one can be gone.
              if (latest.current.activeId === id && takes) {
                // At once, so the keyboard is there before a paste from the menu arrives.
                flushSync(askFocus)
              }
            })
          }
          // An open search starts again in the new terminal and takes the keyboard, so it only stays while it has that.
          if (takesKeyboard || !focused?.closest('.terminal-find')) {
            setFinding(false)
          }
        }
        early.current.filter((event) => event.id === id).forEach(take)
      }
      api.terminal
        .open(root, size.current)
        .catch((error: unknown): TerminalStart => ({
          ok: false,
          error: error instanceof Error ? error.message : NOT_STARTED
        }))
        .then(add)
        .finally(() => {
          window.removeEventListener('keydown', onKey, true)
          window.removeEventListener('mousedown', onPress, true)
          window.removeEventListener('focusin', onFocus, true)
          window.removeEventListener('focusout', onBlur, true)
          window.removeEventListener('blur', onLeave)
          isStarting.current = false
          early.current = []
          setStarting(false)
        })
    },
    [api, askFocus, change, notice, root, setFinding, take, update]
  )

  const end = useCallback(
    (id: string, force: boolean): void => {
      const removeAndFocus = (): void => {
        // Programs can take seconds to end, and the person can be typing somewhere else by then.
        const mayFocus = mayTakeKeyboard(document.activeElement)
        remove(id)
        if (mayFocus) {
          askFocus()
        }
      }
      if (current.current.find((entry) => entry.id === id)?.ended != null) {
        removeAndFocus()
        return
      }
      terminal
        ?.close(id, force)
        .then((result) => {
          if (result.closed) {
            // The main process says which programs could not be stopped, for every way that a terminal closes.
            removeAndFocus()
          } else if (result.programs.length > 0) {
            setClosing({ id, programs: result.programs })
          }
        })
        .catch(() => notice('The terminal could not be closed.'))
    },
    [askFocus, notice, remove, terminal]
  )

  const active = entries.find(({ id }) => id === activeId) ?? null

  return useMemo(
    () => ({
      root,
      entries,
      active,
      starting,
      problem,
      dismissProblem: () => setProblem(null),
      start,
      select: (id) => {
        setActiveId(id)
        setProblem(null)
        askFocus()
      },
      rename: (id, name) => update(id, { name: name.trim() || null }),
      close: (id) => end(id, false),
      closing,
      answerClose: (yes) => {
        setClosing(null)
        if (yes && closing) {
          end(closing.id, true)
        }
      },
      pasting,
      answerPaste: (yes) => {
        setPasting(null)
        if (yes && pasting) {
          current.current.find(({ id }) => id === pasting.id)?.screen.paste(pasting.text)
        }
      },
      finding,
      setFinding,
      findAsked,
      found,
      focusAsked,
      show: () => {
        if (current.current.length === 0) {
          // It asks for the keyboard itself once the terminal is there.
          start()
        } else {
          askFocus()
        }
      },
      notePaste: () => {
        pasteChosen.current = true
      }
    }),
    [
      active,
      askFocus,
      closing,
      end,
      entries,
      findAsked,
      finding,
      focusAsked,
      found,
      pasting,
      problem,
      root,
      setFinding,
      start,
      starting,
      update
    ]
  )
}
