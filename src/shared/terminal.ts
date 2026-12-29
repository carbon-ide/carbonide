/** The messages between the window and the main process about the terminals of the person. Agents get none of them. */

export type TerminalSize = { cols: number; rows: number }

export const DEFAULT_TERMINAL_SIZE: TerminalSize = { cols: 80, rows: 24 }

/** How many lines of output a terminal keeps. */
export const TERMINAL_SCROLLBACK = 10_000

export const MAX_TERMINALS = 20
/** The most characters that one message can type. The window splits a longer paste. */
export const MAX_TERMINAL_INPUT = 64 * 1024
/** The most columns, and the most rows, that a terminal can have. */
export const MAX_CELLS = 1000
const MAX_LINK_LENGTH = 8192

export type TerminalStart = { ok: true; id: string } | { ok: false; error: string }

/** `programs` still run, so nothing was closed. `left` could not be ended. */
export type TerminalClose = { closed: false; programs: string[] } | { closed: true; left: string[] }

export type TerminalEvent =
  | { type: 'output'; id: string; text: string }
  /** The program that runs in the shell now, or null while the shell waits for a command. */
  | { type: 'program'; id: string; program: string | null }
  | { type: 'exit'; id: string; code: number }

export type TerminalPreferences = {
  /** Reads the terminal to a screen reader also when the system does not say that one is in use, as on Linux. */
  screenReader: boolean
}

export const DEFAULT_TERMINAL_PREFERENCES: TerminalPreferences = { screenReader: false }

/** Keeps the fields that are valid. */
export function readTerminalPreferences(value: unknown): Partial<TerminalPreferences> {
  const { screenReader } = (value && typeof value === 'object' ? value : {}) as Partial<TerminalPreferences>
  return typeof screenReader === 'boolean' ? { screenReader } : {}
}

export type TerminalApi = {
  /** Starts the shell of the person in the open project. */
  open: (root: string, size: TerminalSize) => Promise<TerminalStart>
  /** The next four answer whether the main process took the message. */
  write: (id: string, text: string) => Promise<boolean>
  /** Types raw bytes, given as one character for each. As text, those above 0x7F would become two bytes. */
  writeBinary: (id: string, bytes: string) => Promise<boolean>
  resize: (id: string, size: TerminalSize) => Promise<boolean>
  /** Says how many characters of the output are on screen, so a program cannot write faster than the window can show. */
  shown: (id: string, characters: number) => Promise<boolean>
  /** Without `force`, a terminal with a running program stays open. */
  close: (id: string, force: boolean) => Promise<TerminalClose>
  /** Opens a page in the browser. False for anything but http and https. */
  openLink: (url: string) => Promise<boolean>
  onEvent: (listener: (event: TerminalEvent) => void) => () => void
  /** Whether the system says that a screen reader is in use. Linux never says so. */
  screenReader: () => Promise<boolean>
  onScreenReader: (listener: (used: boolean) => void) => () => void
}

function isCells(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_CELLS
}

export function isTerminalSize(value: unknown): value is TerminalSize {
  const { cols, rows } = (value && typeof value === 'object' ? value : {}) as Partial<TerminalSize>
  return isCells(cols) && isCells(rows)
}

export function isTerminalInput(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TERMINAL_INPUT
}

/** The address of a page that a link may open, or null. The text of a link can come from any program. */
export function webLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_LINK_LENGTH) {
    return null
  }
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}
