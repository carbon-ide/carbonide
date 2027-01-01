import { app, BrowserWindow, dialog, ipcMain, type OpenDialogOptions, type SaveDialogOptions } from 'electron'
import { stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  IPC_CHANNELS,
  isChatAnswerRequest,
  isChatControlRequest,
  isChatId,
  isChatSendRequest,
  isChatSteerRequest,
  isEditAction,
  isFolderRequest,
  isLayoutPositions,
  isModelChoice,
  isSavedPermissionMode,
  isWindowAction,
  parseChatPreferences,
  parseChatSettings,
  readChatView,
  readDiffView,
  type BriefConfirmResult,
  type CarbonideSettings,
  type ChatAgentResult,
  type ChatCatalog,
  type ChatResult,
  type ChatSendResult,
  type LayoutLoad,
  type ProjectCloseResult,
  type ProjectOpenResult,
  type ProjectSnapshot,
  type SettingsPatch
} from '../shared/ipc'
import { isAbsoluteAdapterCwd } from '../shared/adapters'
import { RUN_NOT_AVAILABLE } from '../shared/agent-runs'
import { parseAppearance } from '../shared/appearance'
import {
  isChatRewindRequest,
  isPreviewRequest,
  type ChatRewindResult,
  type ChatSetup,
  type FilesResult,
  type FolderListing,
  type PreviewResult
} from '../shared/chat'
import { isFolderIdentity } from '../shared/folder'
import { isMcpServerInput, parseHiddenSkills, type McpResult } from '../shared/mcp'
import { isChatAppRequest, isFileData, safeFileName, type ChatAppResult } from '../shared/mcp-apps'
import { parsePanelLayout } from '../shared/panels'
import { isSearchRequest, type SearchResult } from '../shared/search'
import { APP_NAME } from '../shared/shell'
import {
  SKILLS_CHECK_FAILED,
  isSkillApprovals,
  type SkillsCheck,
  type SkillsRefusal,
  type SkillsResult
} from '../shared/skills'
import type { CloneProgress } from '../shared/start'
import { readTerminalPreferences } from '../shared/terminal'
import { parseThemeSettings } from '../shared/themes'
import { isThreadsChange, type ThreadTitleResult, type ThreadsLoad, type ThreadsSaved } from '../shared/threads'
import { isWorkspaceCall, type WorkspaceResult } from '../shared/workspace'
import { describeFiles, describePicked, removeOldAttachments, saveAttachment } from './attachments'
import type { HostRuntime } from './host'
import { readProjectLayout, writeProjectLayoutCanvas } from './layout'
import type { McpStore } from './mcp-servers'
import { recentProjects, type NewFolderResult, type NewProjects } from './new-projects'
import { sendToPage } from './page'
import { forgetLastProject, forgetRecentProject, readSettings, rememberOpenedProject, updateSettings } from './persist'
import { readPreview } from './preview'
import { declinedSkills, declineSkills, shouldAsk } from './skills'
import { mayCloseTerminals } from './terminal-ipc'
import type { Terminals } from './terminals'
import { registerThemeIpc } from './theme-ipc'
import type { Themes } from './themes'
import { requestThreadTitle } from './thread-title'
import { readProjectThreads, writeProjectThreads } from './threads'
import { showTextSize } from './window'

export type IpcContext = {
  userDataDir: string
  host: HostRuntime
  themes: Pick<Themes, 'state' | 'folder' | 'files' | 'restoreFolder' | 'settingsChanged'>
  /** Hears whether the window holds theme text that is not saved. */
  onUnsavedTheme: (unsaved: boolean) => void
  getWindow: () => BrowserWindow | null
  mcp: McpStore
  /** They belong to the open project, so they close with it. */
  terminals: Pick<Terminals, 'root' | 'running' | 'hold' | 'closeAll'>
  newProjects: NewProjects
}

export async function layoutRootAllowed(context: IpcContext, root: string): Promise<boolean> {
  // The host comes second, because a full read of the project can keep it busy for seconds.
  if (readSettings(context.userDataDir).recentProjects.includes(root)) {
    return true
  }
  try {
    return (await context.host.getProject()).root === root
  } catch {
    return false
  }
}

function fail(error: string): ProjectOpenResult {
  return { ok: false, canceled: false, error }
}

function rememberProject(context: IpcContext, root: string): void {
  try {
    rememberOpenedProject(context.userDataDir, root)
  } catch {
    // The host already opened the project. A settings write failure is separate.
  }
}

/** Each open gets a number when it is requested, so a new folder that took a while does not replace a later choice. */
let lastRequested = 0
/** The highest number of an open that succeeded. */
let lastOpened = 0
/** The opens that still run. None of them rejects. */
const runningOpens = new Set<Promise<ProjectOpenResult>>()

export async function openProjectPath(
  context: IpcContext,
  path: unknown
): Promise<ProjectOpenResult> {
  if (typeof path !== 'string' || path.trim().length === 0 || !isAbsolute(path)) {
    return fail('Choose a folder on disk.')
  }
  const opening = askHostToOpen(context, path)
  runningOpens.add(opening)
  const result = await opening
  runningOpens.delete(opening)
  return result
}

const TERMINAL_WAITS = 'The folder can still open, so a terminal keeps what you type until the host answers.'

async function askHostToOpen(context: IpcContext, path: string): Promise<ProjectOpenResult> {
  lastRequested += 1
  const request = lastRequested
  const { terminals } = context
  const remember = (root: string): void => {
    lastOpened = Math.max(lastOpened, request)
    rememberProject(context, root)
  }
  const terminalRoot = terminals.root()
  // The answer only covers what runs now, so nothing new may start until the project has changed or stays. That also
  // goes for a terminal that is opened in the meantime.
  const release = terminals.hold(path)
  let late: Promise<string | null> | undefined
  try {
    if (terminalRoot !== null && terminalRoot !== path) {
      if (!(await mayCloseTerminals(terminals, context.getWindow(), 'the project'))) {
        return { ok: false, canceled: true }
      }
    }
    const result = await context.host.openProject(path, (answer) => {
      late = answer
    })
    if (!result.ok) {
      return fail(result.error)
    }
    remember(result.root)
    // Not before the project is open, because a folder that is refused leaves the earlier project open.
    await terminals.closeAll(result.root)
    return { ok: true, root: result.root, folder: result.folder }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'The host could not open that folder.'
    return fail(late && terminalRoot !== path ? `${reason}. ${TERMINAL_WAITS}` : reason)
  } finally {
    if (late) {
      // The project can still change, and the answer does not cover a program that starts until then.
      void late
        .then(async (root) => {
          if (root !== null) {
            remember(root)
            await terminals.closeAll(root)
          }
        })
        .finally(release)
        .catch((error: unknown) => console.error(error))
    } else {
      release()
    }
  }
}

export function registerIpc(context: IpcContext): void {
  ipcMain.handle(IPC_CHANNELS.hostHeartbeat, async () => {
    return context.host.heartbeat()
  })

  ipcMain.handle(IPC_CHANNELS.hostRestart, async (_event, restartToken: unknown) => {
    if (typeof restartToken !== 'string') {
      throw new Error('A restart must name the background process.')
    }
    return context.host.restart(restartToken)
  })

  ipcMain.handle(IPC_CHANNELS.projectOpen, async () => {
    const window = context.getWindow()
    const options: OpenDialogOptions = {
      title: 'Open project',
      properties: ['openDirectory']
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)

    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false, canceled: true } satisfies ProjectOpenResult
    }

    return openProjectPath(context, result.filePaths[0])
  })

  ipcMain.handle(IPC_CHANNELS.projectOpenPath, async (_event, path: unknown) => {
    if (typeof path !== 'string' || !readSettings(context.userDataDir).recentProjects.includes(path)) {
      return fail('Choose a recent project.')
    }
    return openProjectPath(context, path)
  })

  ipcMain.handle(IPC_CHANNELS.projectClose, async (): Promise<ProjectCloseResult> => {
    const { terminals } = context
    // The answer only covers what runs now, so nothing new may start until the project has closed or stays.
    const release = terminals.hold()
    let warning: string | undefined
    try {
      if (!(await mayCloseTerminals(terminals, context.getWindow(), 'the project'))) {
        return { ok: false, canceled: true }
      }
      await context.host.closeProject()
      // Not after the terminals, which can take seconds to end. A project that opens in the meantime must be saved last.
      try {
        updateSettings(context.userDataDir, { lastProjectPath: null })
      } catch (error) {
        // The host already closed the project, so this is not a failed close.
        const reason = error instanceof Error ? error.message : 'The settings could not be written.'
        warning = `The project was closed, but this could not be saved, so the next launch may open it again. ${reason}`
      }
      // Not before the project is closed, because it stays open when the host fails.
      await terminals.closeAll()
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'The host did not answer.'
      return { ok: false, canceled: false, error: `The project could not be closed. ${reason}` }
    } finally {
      release()
    }
    return warning === undefined ? { ok: true } : { ok: true, warning }
  })

  ipcMain.handle(IPC_CHANNELS.startRecents, () => recentProjects(context.userDataDir))

  ipcMain.handle(IPC_CHANNELS.startForget, (_event, path: unknown) => {
    if (typeof path === 'string') {
      forgetRecentProject(context.userDataDir, path)
    }
    return recentProjects(context.userDataDir)
  })

  const { newProjects } = context
  ipcMain.handle(IPC_CHANNELS.startFolder, () => newProjects.folder())

  ipcMain.handle(IPC_CHANNELS.startPickFolder, async () => {
    const window = context.getWindow()
    const options: OpenDialogOptions = {
      title: 'Choose where new projects go',
      properties: ['openDirectory', 'createDirectory']
    }
    const { canceled, filePaths } = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (!canceled && filePaths[0]) {
      newProjects.setFolder(filePaths[0])
    }
    return newProjects.folder()
  })

  ipcMain.handle(IPC_CHANNELS.startPlan, (_event, name: unknown) => newProjects.plan(name))

  const openCreated = async (make: () => Promise<NewFolderResult>): Promise<ProjectOpenResult> => {
    const requestedBefore = lastRequested
    const made = await make()
    if (!made.ok) {
      return made
    }
    while (runningOpens.size > 0) {
      await Promise.all(runningOpens)
    }
    if (lastOpened > requestedBefore) {
      // The window clears its notice when a project opens, so the answer of that open has to go out first.
      await new Promise((resolve) => setImmediate(resolve))
      return fail(`${made.path} was created, but not opened, because you chose another project in the meantime.`)
    }
    const opened = await openProjectPath(context, made.path)
    return opened.ok || opened.canceled
      ? opened
      : fail(`${made.path} was created, but it could not be opened. ${opened.error}`)
  }

  ipcMain.handle(IPC_CHANNELS.startCreate, (_event, path: unknown) => openCreated(() => newProjects.create(path)))

  ipcMain.handle(IPC_CHANNELS.startClone, (_event, address: unknown, path: unknown) => {
    const report = (progress: CloneProgress): void =>
      sendToPage(context.getWindow(), IPC_CHANNELS.startCloneProgress, progress)
    return openCreated(async () => {
      const made = await newProjects.clone(address, path, report)
      if (made.ok) {
        report({ step: 'Opening the project', percent: null, cloned: true })
      }
      return made
    })
  })

  ipcMain.handle(IPC_CHANNELS.startCancelClone, () => newProjects.cancel())

  ipcMain.handle(IPC_CHANNELS.startSample, () => openCreated(newProjects.sample))

  ipcMain.handle(IPC_CHANNELS.startOpenDropped, async (_event, path: unknown) => {
    const isFolder =
      typeof path === 'string' &&
      isAbsolute(path) &&
      (await stat(path).then(
        (found) => found.isDirectory(),
        () => false
      ))
    return isFolder ? openProjectPath(context, path) : fail('Drop a folder to open it as a project.')
  })

  ipcMain.handle(IPC_CHANNELS.projectGet, async (): Promise<ProjectSnapshot> => {
    try {
      return await context.host.getProject()
    } catch {
      return { root: null, unknown: true }
    }
  })

  // A host that does not answer is not a project without a map, so the window gets to know.
  ipcMain.handle(IPC_CHANNELS.graphGet, () => context.host.getGraph())

  ipcMain.handle(IPC_CHANNELS.graphParts, async (_event, page: unknown) => {
    if (typeof page !== 'string') {
      return null
    }
    try {
      return await context.host.getPageParts(page)
    } catch {
      return null
    }
  })

  ipcMain.handle(IPC_CHANNELS.briefsGet, async () => {
    try {
      return await context.host.getBriefs()
    } catch {
      return null
    }
  })

  ipcMain.handle(
    IPC_CHANNELS.briefsConfirm,
    async (
      _event,
      root: unknown,
      id: unknown,
      line: unknown,
      revision: unknown,
      hostId: unknown
    ): Promise<BriefConfirmResult> => {
      if (
        typeof root !== 'string' ||
        typeof id !== 'string' ||
        typeof line !== 'string' ||
        typeof revision !== 'number' ||
        typeof hostId !== 'string'
      ) {
        return { ok: false, error: 'Open a project first.' }
      }
      try {
        return await context.host.confirmBrief(root, id, line, revision, hostId)
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'The host did not answer.' }
      }
    }
  )

  /** Every folder that the host checked."Not now" names one of them, wherever the project path leads by then. */
  const checkedFolders = new Set<string>()

  ipcMain.handle(IPC_CHANNELS.skillsCheck, async (_event, root: unknown): Promise<SkillsCheck | SkillsRefusal | null> => {
    if (typeof root !== 'string') {
      return null
    }
    try {
      const state = await context.host.checkSkills(root)
      if (!state || 'error' in state) {
        return state
      }
      checkedFolders.add(state.folder)
      return { ...state, ask: shouldAsk(state, declinedSkills(context.userDataDir, state.folder)) }
    } catch {
      return { error: SKILLS_CHECK_FAILED }
    }
  })

  const changeSkills = async (
    root: unknown,
    folder: unknown,
    work: (root: string, folder: string) => Promise<SkillsResult>
  ): Promise<SkillsResult> => {
    if (typeof root !== 'string' || typeof folder !== 'string') {
      return { ok: false, changed: [], error: 'Open a project first.' }
    }
    try {
      return await work(root, folder)
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'The host did not answer.'
      return { ok: false, changed: [], error: `It is not known which files were changed: ${reason}` }
    }
  }

  ipcMain.handle(IPC_CHANNELS.skillsAdd, (_event, root: unknown, folder: unknown, changes: unknown) =>
    changeSkills(root, folder, (open, asked) =>
      context.host.addSkills(open, asked, isSkillApprovals(changes) ? changes : [])
    )
  )

  ipcMain.handle(IPC_CHANNELS.skillsRemove, async (_event, root: unknown, folder: unknown, changes: unknown) => {
    const result = await changeSkills(root, folder, (open, asked) =>
      context.host.removeSkills(open, asked, isSkillApprovals(changes) ? changes : [])
    )
    // The host refuses any other folder than the open one, so this is the folder that the files were in.
    if (typeof folder === 'string' && result.ok) {
      // Removing the files says no to adding them. If a teammate adds them again, a later update is still offered.
      try {
        declineSkills(context.userDataDir, folder, 0)
      } catch {
        // The files are gone all the same. The next start then asks once more.
      }
    }
    return result
  })

  ipcMain.handle(IPC_CHANNELS.skillsNotNow, async (_event, folder: unknown, version: unknown): Promise<void> => {
    // Only a project that was open has a checked folder.
    if (typeof folder === 'string' && checkedFolders.has(folder) && typeof version === 'number') {
      declineSkills(context.userDataDir, folder, version)
    }
  })

  ipcMain.handle(IPC_CHANNELS.layoutGet,async (_event, root: unknown): Promise<LayoutLoad> => {
    if (typeof root !== 'string' || root.length === 0) {
      throw new Error('Layout reads must name the project.')
    }
    if (!(await layoutRootAllowed(context, root))) {
      throw new Error('Layout reads must name an opened project.')
    }
    return readProjectLayout(context.userDataDir, root)
  })

  ipcMain.handle(
    IPC_CHANNELS.layoutSet,
    async (_event, root: unknown, canvas: unknown, positions: unknown): Promise<LayoutLoad> => {
      if (typeof root !== 'string' || root.length === 0) {
        throw new Error('Layout saves must name the open project.')
      }
      if (!(await layoutRootAllowed(context, root))) {
        throw new Error('Layout saves must name an opened project.')
      }
      if (typeof canvas !== 'string' || canvas.length === 0 || !isLayoutPositions(positions)) {
        throw new Error('Layout positions were not valid.')
      }
      return writeProjectLayoutCanvas(context.userDataDir, root, canvas, positions)
    }
  )

  ipcMain.handle(IPC_CHANNELS.recentsGet, () => {
    return readSettings(context.userDataDir).recentProjects
  })

  ipcMain.handle(IPC_CHANNELS.settingsGet, () => {
    return readSettings(context.userDataDir)
  })

  ipcMain.handle(IPC_CHANNELS.settingsSet, (_event, patch: unknown) => {
    const nextPatch: SettingsPatch & Required<Pick<SettingsPatch, 'appearance'>> = { appearance: {} }
    const raw = (patch && typeof patch === 'object' ? patch : {}) as SettingsPatch
    const { theme, chat, chatView, diffView, permissionMode, delegateApproval, hiddenSkills } = raw
    nextPatch.theme = parseThemeSettings(theme)
    nextPatch.appearance = parseAppearance(raw.appearance)
    nextPatch.composer = parseChatSettings(raw.composer)
    nextPatch.terminal = readTerminalPreferences(raw.terminal)
    // Something damaged must not reset what is saved.
    if (chat && typeof chat === 'object' && !Array.isArray(chat)) {
      nextPatch.chat = parseChatPreferences(chat)
    }
    if (chatView) {
      nextPatch.chatView = readChatView(chatView)
    }
    if (diffView) {
      nextPatch.diffView = readDiffView(diffView)
    }
    if (isSavedPermissionMode(permissionMode) && isAbsoluteAdapterCwd(permissionMode.root)) {
      nextPatch.permissionMode = permissionMode
    }
    if (delegateApproval && isAbsoluteAdapterCwd(delegateApproval.root)) {
      const { root, folder } = delegateApproval
      if (folder === null || isFolderIdentity(folder)) {
        nextPatch.delegateApproval = { root, folder }
      }
    }
    const layout = parsePanelLayout(raw.panels?.layout)
    if (raw.panels && layout && isAbsoluteAdapterCwd(raw.panels.root)) {
      nextPatch.panels = { root: raw.panels.root, layout }
    }
    if (hiddenSkills && isAbsoluteAdapterCwd(hiddenSkills.root)) {
      const { root } = hiddenSkills
      const names = parseHiddenSkills({ [root]: hiddenSkills.names })[root]
      if (names) {
        nextPatch.hiddenSkills = { root, names }
      }
    }
    const saved = updateSettings(context.userDataDir, nextPatch)
    context.themes.settingsChanged()
    const window = context.getWindow()
    if (window && nextPatch.appearance.textSize) {
      showTextSize(window, saved.appearance.textSize)
    }
    return saved
  })

  registerThemeIpc(context)

  const NOT_VALID: McpResult = { ok: false, error: 'That MCP server is not valid.' }
  const changeServers = async (work: () => McpResult | Promise<McpResult>): Promise<McpResult> => {
    try {
      return await work()
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'The MCP servers could not be changed.' }
    }
  }

  ipcMain.handle(IPC_CHANNELS.mcpSave, (_event, input: unknown) =>
    isMcpServerInput(input) ? changeServers(() => context.mcp.save(input)) : NOT_VALID
  )
  ipcMain.handle(IPC_CHANNELS.mcpEnable, (_event, name: unknown, enabled: unknown) =>
    typeof name === 'string' ? changeServers(() => context.mcp.enable(name, enabled === true)) : NOT_VALID
  )
  ipcMain.handle(IPC_CHANNELS.mcpRemove, (_event, name: unknown) =>
    typeof name === 'string' ? changeServers(() => context.mcp.remove(name)) : NOT_VALID
  )
  ipcMain.handle(IPC_CHANNELS.mcpSignIn, (_event, name: unknown) =>
    typeof name === 'string' ? changeServers(() => context.mcp.signIn(name)) : NOT_VALID
  )

  ipcMain.handle(IPC_CHANNELS.agentRunStart, async () => {
    try {
      return await context.host.startAgentRun()
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'The host could not start the agent run.'
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunStop, async (_event, runId: unknown) => {
    if (typeof runId !== 'string' || runId.trim().length === 0) {
      return { ok: false, error: RUN_NOT_AVAILABLE }
    }
    try {
      return await context.host.stopAgentRun(runId)
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'The host could not stop the agent run.'
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunList, async () => {
    try {
      return await context.host.listAgentRuns()
    } catch {
      return { runs: [] }
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunAccept, async (_event, runId: unknown) => {
    if (typeof runId !== 'string' || runId.trim().length === 0) {
      return { ok: false, error: RUN_NOT_AVAILABLE }
    }
    try {
      return await context.host.acceptAgentRun(runId)
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'The host could not accept the agent run.'
      }
    }
  })

  ipcMain.handle(
    IPC_CHANNELS.agentRunDiscard,
    async (_event, runId: unknown, copyQuestionShown: unknown, discardToken: unknown) => {
      if (typeof runId !== 'string' || runId.trim().length === 0) {
        return { ok: false, error: RUN_NOT_AVAILABLE }
      }
      try {
        return await context.host.discardAgentRun(
          runId,
          copyQuestionShown === true,
          typeof discardToken === 'string' ? discardToken : undefined
        )
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The host could not discard the agent run.'
        }
      }
    }
  )

  const chatRequest = async (work: () => Promise<ChatSendResult>): Promise<ChatSendResult> => {
    try {
      return await work()
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'The host could not answer the chat.' }
    }
  }

  // A host that fails here rejects, so the window can tell that apart from a vendor without models.
  ipcMain.handle(IPC_CHANNELS.chatOptions, () => context.host.chatOptions())

  ipcMain.handle(IPC_CHANNELS.chatLimits, async (_event, request: unknown) =>
    isModelChoice(request) ? context.host.chatLimits(request) : []
  )

  const readChatSetup = async (root: string): Promise<ChatSetup> => {
    const { servers, logins, problems } = await context.mcp.resolve()
    return {
      visuals: true,
      themesFolder: context.themes.folder,
      mcpServers: servers,
      mcpLogins: logins,
      hiddenSkills: readSettings(context.userDataDir).hiddenSkills[root] ?? [],
      setupProblems: problems
    }
  }
  context.host.provideChatSetup(readChatSetup)

  ipcMain.handle(IPC_CHANNELS.chatSend, (_event, request: unknown) =>
    isChatSendRequest(request)
      ? // The setup replaces whatever the window sent. It does not know the secrets, and it must not name servers itself.
        chatRequest(() => context.host.sendChat(request, () => readChatSetup(request.root)))
      : ({ ok: false, error: 'Open a project and write a message first.' } satisfies ChatResult)
  )

  ipcMain.handle(IPC_CHANNELS.chatStop, (_event, chatId: unknown) =>
    isChatId(chatId)
      ? chatRequest(() => context.host.stopChat(chatId))
      : ({ ok: false, error: 'No turn is running.' } satisfies ChatResult)
  )

  ipcMain.handle(IPC_CHANNELS.chatAnswer, (_event, request: unknown) =>
    isChatAnswerRequest(request)
      ? chatRequest(() => context.host.answerChat(request))
      : ({ ok: false, error: 'That answer is not valid.' } satisfies ChatResult)
  )

  ipcMain.handle(IPC_CHANNELS.chatRewind, async (_event, request: unknown): Promise<ChatRewindResult> => {
    if (!isChatRewindRequest(request)) {
      return { ok: false, error: 'That message is not available any more.' }
    }
    try {
      return await context.host.rewindChat(request)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'The host could not rewind the chat.' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspace, async (_event, call: unknown): Promise<WorkspaceResult> => {
    if (!isWorkspaceCall(call)) {
      return { ok: false, error: 'That file request is not valid.' }
    }
    try {
      return await context.host.workspace(call)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'The host could not read the files.' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.searchFind, async (_event, request: unknown): Promise<SearchResult> => {
    if (!isSearchRequest(request)) {
      return { ok: false, canceled: false, error: 'That search is not valid.' }
    }
    try {
      return await context.host.findText(request)
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'The host could not search the project.'
      return { ok: false, canceled: false, error: reason }
    }
  })

  ipcMain.handle(IPC_CHANNELS.searchCancel, async (): Promise<void> => {
    // A host that is gone has no search left to cancel.
    await context.host.cancelSearch().catch(() => undefined)
  })

  ipcMain.handle(IPC_CHANNELS.chatApp, async (_event, request: unknown): Promise<ChatAppResult> => {
    if (!isChatAppRequest(request)) {
      return { ok: false, error: 'That request of the app is not valid.' }
    }
    try {
      return await context.host.useChatApp(request)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'The host could not answer the app.' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.chatSteer, (_event, request: unknown) =>
    isChatSteerRequest(request)
      ? chatRequest(() => context.host.steerChat(request))
      : ({ ok: false, error: 'Write a message first.' } satisfies ChatResult)
  )

  ipcMain.handle(IPC_CHANNELS.chatControl, (_event, request: unknown) =>
    isChatControlRequest(request)
      ? chatRequest(() => context.host.controlChat(request))
      : ({ ok: false, error: 'That action is not valid.' } satisfies ChatResult)
  )

  // A failure of these three reaches the renderer, because an empty list would say that there is nothing.
  ipcMain.handle(IPC_CHANNELS.chatCatalog, async (_event, root: unknown): Promise<ChatCatalog> => {
    if (typeof root !== 'string' || !root) {
      return { files: [], skills: [] }
    }
    const catalog = await context.host.getChatCatalog(root)
    const names = readSettings(context.userDataDir).hiddenSkills[root] ?? []
    const hidden = catalog.skills.filter(({ name }) => names.includes(name))
    return hidden.length > 0
      ? { ...catalog, skills: catalog.skills.filter((skill) => !hidden.includes(skill)), hidden }
      : catalog
  })

  ipcMain.handle(
    IPC_CHANNELS.chatFolder,
    async (_event, root: unknown, folder: unknown, limit: unknown): Promise<FolderListing> => {
      const request = { root, folder, limit }
      if (!isFolderRequest(request)) {
        throw new Error('That folder is not valid.')
      }
      return context.host.getProjectFolder(request)
    }
  )

  ipcMain.handle(IPC_CHANNELS.chatAgents, () => context.host.listAgents())

  ipcMain.handle(IPC_CHANNELS.filesDescribe, async (_event, paths: unknown): Promise<FilesResult> => {
    const valid = Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : []
    // The host can be busy for seconds, so a file on this computer must not wait for it.
    return describeFiles(valid, knownFolders(), openProject)
  })

  ipcMain.handle(IPC_CHANNELS.filesSave, async (_event, name: unknown, data: unknown): Promise<FilesResult> => {
    if (typeof name !== 'string' || !(data instanceof Uint8Array)) {
      return { files: [], errors: ['That file could not be attached.'] }
    }
    return saveAttachment(context.userDataDir, name, data)
  })

  ipcMain.handle(IPC_CHANNELS.filesPick, async (_event, what: unknown): Promise<FilesResult> => {
    const window = context.getWindow()
    const options: OpenDialogOptions =
      what === 'folder'
        ? { title: 'Attach a folder', properties: ['openDirectory'] }
        : { title: 'Attach files', properties: ['openFile', 'multiSelections'] }
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return describePicked(result.canceled ? [] : result.filePaths)
  })

  ipcMain.handle(IPC_CHANNELS.filesExport, async (_event, name: unknown, data: unknown): Promise<ChatResult> => {
    if (typeof name !== 'string' || !isFileData(data)) {
      return { ok: false, error: 'That file is not valid.' }
    }
    const window = context.getWindow()
    // Only the user chooses the place. A name alone would let a page write next to the app.
    const options: SaveDialogOptions = {
      title: 'Save a file from an app',
      defaultPath: join(app.getPath('downloads'), safeFileName(name))
    }
    const { canceled, filePath } = window
      ? await dialog.showSaveDialog(window, options)
      : await dialog.showSaveDialog(options)
    if (canceled || !filePath) {
      return { ok: false, error: 'The file was not saved.' }
    }
    try {
      await writeFile(filePath, Buffer.from(data, 'base64'))
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'The file could not be saved.' }
    }
  })

  /** The folders of the runs. The host sends the list before the agent of a new run starts. */
  let runFolders: string[] = []
  context.host.onAgentRunsUpdated(({ runs }) => {
    runFolders = runs.map((run) => run.cwd)
  })

  const knownFolders = (): string[] => [...runFolders, ...readSettings(context.userDataDir).recentProjects]

  /** The project is missing from the recent ones when the settings could not be saved. */
  async function openProject(): Promise<string[]> {
    const project = await context.host.getProject().catch(() => null)
    return project?.root ? [project.root] : []
  }

  /**
   * The ones of these folders that the user opened as a project, or that a run works in. A preview may follow links to
   * another computer inside them, so the window can only choose among folders that are known here.
   */
  async function openedFolders(folders: string[]): Promise<string[]> {
    const saved = knownFolders()
    const known = folders.every((folder) => saved.includes(folder)) ? saved : [...saved, ...(await openProject())]
    return folders.filter((folder) => known.includes(folder))
  }

  /** The reads that the window can still stop, by their id. */
  const previews = new Map<string, AbortController>()

  ipcMain.handle(IPC_CHANNELS.filesPreview, async (_event, request: unknown): Promise<PreviewResult> => {
    if (!isPreviewRequest(request)) {
      return { ok: false, error: 'That file could not be opened.' }
    }
    const { path, id } = request
    const stop = new AbortController()
    if (id !== undefined) {
      previews.set(id, stop)
    }
    try {
      return await readPreview({ path, bases: await openedFolders(request.bases) }, stop.signal)
    } finally {
      if (id !== undefined) {
        previews.delete(id)
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.filesStopPreview, (_event, id: unknown): void => {
    if (typeof id === 'string') {
      previews.get(id)?.abort()
    }
  })

  // Only the window can read the stashes, so it asks for this when it starts.
  ipcMain.handle(IPC_CHANNELS.filesRemoveOld, async (_event, stashed: unknown): Promise<void> => {
    const isKnown = Array.isArray(stashed) && stashed.every((text) => typeof text === 'string')
    await removeOldAttachments(context.userDataDir, isKnown ? stashed : null)
  })

  /** The folders that were read and may be written. The window can name no other one. */
  const threadKeys = new Set<string>()

  ipcMain.handle(IPC_CHANNELS.threadsLoad, async (_event, root: unknown): Promise<ThreadsLoad> => {
    const allowed = typeof root === 'string' && (await layoutRootAllowed(context, root))
    // This only says where the threads are saved. A link can lead to another project by now, so the path is not resolved
    // again.
    const folder = allowed ? context.host.openedFolder(root) : null
    if (folder === null) {
      throw new Error('Thread reads must name an opened project.')
    }
    const loaded = readProjectThreads(context.userDataDir, folder)
    if (loaded.writable) {
      threadKeys.add(loaded.key)
    } else {
      threadKeys.delete(loaded.key)
    }
    return loaded
  })

  const saveThreads = (key: unknown, change: unknown): void => {
    if (typeof key !== 'string' || !threadKeys.has(key) || !isThreadsChange(change)) {
      throw new Error('The threads were not valid, so they were not saved.')
    }
    writeProjectThreads(context.userDataDir, key, change)
  }

  ipcMain.handle(IPC_CHANNELS.threadsSave, (_event, key: unknown, change: unknown) => saveThreads(key, change))

  /** The window goes away after this and has the only copy, so a failure is not passed over. */
  const flushThreads = (key: unknown, change: unknown): ThreadsSaved => {
    for (;;) {
      try {
        saveThreads(key, change)
        return { ok: true }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The threads could not be saved.'
        console.error(message)
        const choice = dialog.showMessageBoxSync({
          type: 'error',
          title: APP_NAME,
          message: 'The last changes to the threads could not be saved.',
          detail: `${message}\n\nWithout them, the newest messages and drafts are lost.`,
          buttons: ['Try again', 'Go on without saving'],
          defaultId: 0,
          cancelId: 1,
          noLink: true
        })
        if (choice !== 0) {
          return { ok: false, error: message }
        }
      }
    }
  }

  ipcMain.on(IPC_CHANNELS.threadsFlush, (event, key: unknown, change: unknown) => {
    // The window waits for this before it closes.
    event.returnValue = flushThreads(key, change)
  })

  ipcMain.handle(IPC_CHANNELS.threadsTitle, async (_event, prompt: unknown): Promise<ThreadTitleResult> => {
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      return { ok: false, error: 'There is no message to make a title from.' }
    }
    return requestThreadTitle(readSettings(context.userDataDir).chat.titles, prompt)
  })

  ipcMain.handle(IPC_CHANNELS.chatAgent, async (_event, chatId: unknown): Promise<ChatAgentResult> => {
    if (!isChatId(chatId)) {
      return { ok: false, error: 'Open a project first.' }
    }
    try {
      return await context.host.chatAgent(chatId)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'The host could not check the agents.' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.chatPickFiles, async (): Promise<string[]> => {
    const window = context.getWindow()
    const options: OpenDialogOptions = { title: 'Attach files', properties: ['openFile', 'multiSelections'] }
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return result.canceled ? [] : result.filePaths
  })

  ipcMain.handle(IPC_CHANNELS.frameControl, (_event, action: unknown): void => {
    const window = context.getWindow()
    if (!window || !isWindowAction(action)) {
      return
    }
    if (action === 'minimize') {
      window.minimize()
    } else if (action === 'close') {
      window.close()
    } else if (window.isMaximized()) {
      window.unmaximize()
    } else {
      window.maximize()
    }
  })

  ipcMain.handle(IPC_CHANNELS.frameEdit, (_event, action: unknown): void => {
    if (isEditAction(action)) {
      context.getWindow()?.webContents[action]()
    }
  })

  ipcMain.handle(IPC_CHANNELS.frameMaximized, (): boolean => context.getWindow()?.isMaximized() ?? false)

  ipcMain.handle(IPC_CHANNELS.appAbout, async () => {
    const window = context.getWindow()
    const options = {
      type: 'info' as const,
      title: `About ${APP_NAME}`,
      message: APP_NAME,
      detail: `Carbonide is a node-and-flow IDE for Next.js apps.\nVersion ${app.getVersion()}`
    }
    if (window) {
      await dialog.showMessageBox(window, options)
      return
    }
    await dialog.showMessageBox(options)
  })
}

export function broadcastToWindows(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    sendToPage(window, channel, payload)
  }
}

export async function restoreLastProject(context: IpcContext): Promise<CarbonideSettings> {
  const settings = readSettings(context.userDataDir)
  if (settings.lastProjectPath) {
    try {
      const opened = await context.host.openProject(settings.lastProjectPath, (late) => {
        void late.then((root) => {
          if (root !== null) {
            rememberProject(context, root)
          }
        })
      })
      if (!opened.ok) {
        const latest = readSettings(context.userDataDir)
        if (
          latest.lastProjectPath === settings.lastProjectPath &&
          opened.code === 'not-next'
        ) {
          const live = await context.host.getProject().catch(() => undefined)
          if (live?.root !== settings.lastProjectPath) {
            // Another project can be saved while the host answers.
            forgetLastProject(context.userDataDir, settings.lastProjectPath)
          }
        }
        return readSettings(context.userDataDir)
      }
      rememberProject(context, opened.root)
    } catch {
      return readSettings(context.userDataDir)
    }
  }
  return readSettings(context.userDataDir)
}
