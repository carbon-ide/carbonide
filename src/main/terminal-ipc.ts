import {
  dialog,
  ipcMain,
  type App,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type MessageBoxOptions
} from 'electron'
import { IPC_CHANNELS, type ProjectSnapshot } from '../shared/ipc'
import { APP_NAME } from '../shared/shell'
import {
  isTerminalInput,
  isTerminalSize,
  webLink,
  type TerminalClose,
  type TerminalStart
} from '../shared/terminal'
import type { Terminals } from './terminals'

export type GetWindow = () => BrowserWindow | null

export type TerminalIpcContext = {
  terminals: Terminals
  getWindow: GetWindow
  getProject: () => Promise<ProjectSnapshot>
  openExternal: (url: string) => Promise<void>
  screenReader: () => boolean
}

/** Answers only the page of the window itself. A page of an agent and any other frame get `refused`. */
export function answerWindow(
  getWindow: GetWindow
): <Result>(channel: string, refused: Result, work: (...args: unknown[]) => Result | Promise<Result>) => void {
  const fromWindow = ({ senderFrame }: IpcMainInvokeEvent): boolean => {
    const page = getWindow()?.webContents.mainFrame
    return page !== undefined && senderFrame === page
  }
  return (channel, refused, work) =>
    ipcMain.handle(channel, (event, ...args: unknown[]) => (fromWindow(event) ? work(...args) : refused))
}

export function registerTerminalIpc({
  terminals,
  getWindow,
  getProject,
  openExternal,
  screenReader
}: TerminalIpcContext): void {
  const handle = answerWindow(getWindow)

  const notStarted: TerminalStart = { ok: false, error: 'That request to start a terminal is not valid.' }
  handle<TerminalStart>(IPC_CHANNELS.terminalOpen, notStarted, async (root, size) => {
    if (typeof root !== 'string' || root.length === 0 || !isTerminalSize(size)) {
      return notStarted
    }
    const closedBefore = terminals.timesClosed()
    let project: ProjectSnapshot
    try {
      project = await getProject()
    } catch {
      return { ok: false, error: `${APP_NAME} could not check which project is open.` }
    }
    if (project.root !== root) {
      return { ok: false, error: 'That project is not open.' }
    }
    if (terminals.timesClosed() !== closedBefore) {
      return { ok: false, error: 'The window was closed before the terminal started.' }
    }
    return terminals.open(root, size)
  })
  handle(
    IPC_CHANNELS.terminalWrite,
    false,
    (id, text) => typeof id === 'string' && isTerminalInput(text) && terminals.write(id, text)
  )
  handle(
    IPC_CHANNELS.terminalWriteBinary,
    false,
    (id, bytes) =>
      typeof id === 'string' && isTerminalInput(bytes) && terminals.write(id, Buffer.from(bytes, 'latin1'))
  )
  handle(
    IPC_CHANNELS.terminalResize,
    false,
    (id, size) => typeof id === 'string' && isTerminalSize(size) && terminals.resize(id, size)
  )
  handle(
    IPC_CHANNELS.terminalShown,
    false,
    (id, count) =>
      typeof id === 'string' &&
      Number.isSafeInteger(count) &&
      (count as number) >= 0 &&
      terminals.shown(id, count as number)
  )
  const notClosed: TerminalClose = { closed: false, programs: [] }
  handle<TerminalClose>(IPC_CHANNELS.terminalClose, notClosed, (id, force) =>
    typeof id === 'string' ? terminals.close(id, force === true) : notClosed
  )
  handle(IPC_CHANNELS.terminalLink, false, async (value) => {
    const url = webLink(value)
    if (url === null) {
      return false
    }
    try {
      await openExternal(url)
      return true
    } catch {
      return false
    }
  })
  handle(IPC_CHANNELS.terminalScreenReader, false, screenReader)
}

/**
 * Whether a screen reader is in use. Other tools, such as those for dictation, can turn on parts of the accessibility
 * support too, and they need the terminal without the mode for screen readers. Linux cannot tell.
 */
export function usesScreenReader(
  app: Pick<App, 'getAccessibilitySupportFeatures'>,
  platform: string = process.platform
): boolean {
  return (platform === 'darwin' || platform === 'win32') && app.getAccessibilitySupportFeatures().includes('screenReader')
}

/**
 * Whether the terminals may be closed: at once when nothing runs in them, and otherwise when the person says so.
 * `closing` is what is about to be closed, such as "the project".
 */
export async function mayCloseTerminals(
  terminals: Pick<Terminals, 'running'>,
  window: BrowserWindow | null,
  closing: string
): Promise<boolean> {
  const programs = await terminals.running()
  if (programs.length === 0) {
    return true
  }
  const options: MessageBoxOptions = {
    type: 'warning',
    title: APP_NAME,
    message: `Close ${closing} and stop what runs in the terminal?`,
    detail: `Still running: ${programs.join(', ')}. This stops it with everything it started.`,
    buttons: ['Stop and close', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  }
  const { response } = await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))
  return response === 0
}
