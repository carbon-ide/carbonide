import { APP_NAME } from './shell'
import { isBriefSnapshot, type BriefConfirmResult, type BriefSnapshot } from './briefs'
import type { GraphSnapshot, GraphVersion, LayoutFile, LayoutLoad, LayoutPositions, PagePartsAnswer } from './graph'
import { isGraphSnapshot, isGraphVersion, isLayoutPositions } from './graph'
import type {
  AgentRunActionResult,
  AgentRunList,
  AgentRunSnapshot,
  AgentRunStartResult
} from './agent-runs'
import { isAgentRunList, isAgentRunSnapshot } from './agent-runs'
import type {
  AdapterAttachment,
  AdapterControl,
  AdapterDescriptor,
  AdapterEvent,
  AdapterProvider,
  AdapterResumeRequest,
  AdapterStartRequest,
  AdapterUsageWindow,
  PermissionDecision,
  PermissionMode,
  VendorProvider
} from './adapters'
import {
  isAdapterControl,
  isAdapterDescriptor,
  isAdapterEffort,
  isAdapterEvent,
  isAdapterMcpServers,
  isAdapterProvider,
  isAdapterTurnOptions,
  isPermissionDecision,
  isPermissionMode,
  isVendorProvider
} from './adapters'

import { DEFAULT_APPEARANCE, parseAppearance, type AppearanceSettings } from './appearance'
import { isFolderIdentity, type FolderIdentity } from './folder'
import { parseChatKeys, type ChatKeyChanges } from './keys'
import { parseHiddenSkills, parseMcpServers, type McpApi, type SavedMcpServer } from './mcp'
import { isChatAppRequest, type ChatAppRequest, type ChatAppResult } from './mcp-apps'
import { parsePanels, type PanelLayout } from './panels'
import type { SearchApi, SearchHostRequest, SearchResult } from './search'
import type { SkillsApi, SkillsHostRequest, SkillsRefusal, SkillsResult, SkillsState } from './skills'
import type {
  ChatAgentResult,
  ChatAnswerRequest,
  ChatApi,
  ChatCatalog,
  ChatControlRequest,
  ChatEvent,
  ChatLimitsRequest,
  ChatResult,
  ChatRewindRequest,
  ChatRewindResult,
  ChatSendRequest,
  ChatSendResult,
  ChatSetup,
  ChatSteerRequest,
  FilesApi,
  FolderListing
} from './chat'
import {
  isChatAnswerRequest,
  isChatControlRequest,
  isChatEvent,
  isChatId,
  isChatRewindRequest,
  isChatSendRequest,
  isChatSetup,
  isChatSteerRequest,
  isModelChoice
} from './chat'
import type { AgentResult, AgentsApi } from './agents'
import type { StartApi } from './start'
import {
  DEFAULT_TERMINAL_PREFERENCES,
  readTerminalPreferences,
  type TerminalApi,
  type TerminalPreferences
} from './terminal'
import type { TestsApi } from './tests'
import { DEFAULT_THEME_SETTINGS, parseThemeSettings, type ThemeApi, type ThemeSettings } from './themes'
import { DEFAULT_CHAT_PREFERENCES, parseChatPreferences, type ChatPreferences, type ThreadsApi } from './threads'
import type { WorkspaceApi, WorkspaceCall, WorkspaceResult } from './workspace'

export type {
  AdapterUsageWindow,
  ChatAgentResult,
  ChatAnswerRequest,
  ChatApi,
  ChatCatalog,
  ChatControlRequest,
  ChatEvent,
  ChatLimitsRequest,
  ChatPreferences,
  ChatResult,
  ChatSendRequest,
  ChatSendResult,
  ChatSetup,
  ChatSteerRequest,
  FilesApi
}
export {
  isChatAnswerRequest,
  isChatControlRequest,
  isChatEvent,
  isChatId,
  isChatSendRequest,
  isChatSteerRequest,
  isModelChoice,
  parseChatPreferences
}
export type { BriefConfirmResult, BriefSnapshot, GraphSnapshot, LayoutFile, LayoutLoad, LayoutPositions }
export type { AgentRunActionResult, AgentRunList, AgentRunSnapshot, AgentRunStartResult }
export { isAgentRunList, isAgentRunSnapshot }
export type {
  AdapterDescriptor,
  AdapterEvent,
  AdapterProvider,
  AdapterResumeRequest,
  AdapterStartRequest,
  PermissionDecision
}
export {
  isAdapterDescriptor,
  isAdapterEvent,
  isAdapterProvider,
  isPermissionDecision,
  isPermissionMode
}

export const IPC_CHANNELS = {
  hostHeartbeat: 'carbonide:host:heartbeat',
  hostHeartbeatEvent: 'carbonide:host:heartbeat-event',
  hostNotice: 'carbonide:host:notice',
  hostRestart: 'carbonide:host:restart',
  projectOpen: 'carbonide:project:open',
  projectOpenPath: 'carbonide:project:open-path',
  projectClose: 'carbonide:project:close',
  projectGet: 'carbonide:project:get',
  projectChanged: 'carbonide:project:changed',
  graphGet: 'carbonide:graph:get',
  graphParts: 'carbonide:graph:parts',
  graphUpdated: 'carbonide:graph:updated',
  graphFailed: 'carbonide:graph:failed',
  graphDrawn: 'carbonide:graph:drawn',
  briefsGet: 'carbonide:briefs:get',
  briefsConfirm: 'carbonide:briefs:confirm',
  briefsUpdated: 'carbonide:briefs:updated',
  layoutGet: 'carbonide:layout:get',
  layoutSet: 'carbonide:layout:set',
  recentsGet: 'carbonide:recents:get',
  startRecents: 'carbonide:start:recents',
  startForget: 'carbonide:start:forget',
  startFolder: 'carbonide:start:folder',
  startPickFolder: 'carbonide:start:pick-folder',
  startPlan: 'carbonide:start:plan',
  startCreate: 'carbonide:start:create',
  startClone: 'carbonide:start:clone',
  startCancelClone: 'carbonide:start:cancel-clone',
  startCloneProgress: 'carbonide:start:clone-progress',
  startSample: 'carbonide:start:sample',
  startOpenDropped: 'carbonide:start:open-dropped',
  agentsList: 'carbonide:agents:list',
  agentsOffer: 'carbonide:agents:offer',
  agentsAdd: 'carbonide:agents:add',
  agentsCancel: 'carbonide:agents:cancel',
  agentsRemove: 'carbonide:agents:remove',
  agentsSignIn: 'carbonide:agents:sign-in',
  agentsCancelSignIn: 'carbonide:agents:cancel-sign-in',
  agentsTerms: 'carbonide:agents:terms',
  agentsUpdated: 'carbonide:agents:updated',
  settingsGet: 'carbonide:settings:get',
  settingsSet: 'carbonide:settings:set',
  themeCurrent: 'carbonide:theme:current',
  themeUpdated: 'carbonide:theme:updated',
  themeFilesChanged: 'carbonide:theme:files-changed',
  themeUnsaved: 'carbonide:theme:unsaved',
  themeCreate: 'carbonide:theme:create',
  themeRead: 'carbonide:theme:read',
  themeSave: 'carbonide:theme:save',
  themeShare: 'carbonide:theme:share',
  themeOpenFolder: 'carbonide:theme:open-folder',
  themeListVsCode: 'carbonide:theme:list-vscode',
  themeAddVsCode: 'carbonide:theme:add-vscode',
  appAbout: 'carbonide:app:about',
  frameControl: 'carbonide:frame:control',
  frameEdit: 'carbonide:frame:edit',
  frameMaximized: 'carbonide:frame:maximized',
  frameMaximizedEvent: 'carbonide:frame:maximized-event',
  agentRunStart: 'carbonide:agent-run:start',
  agentRunStop: 'carbonide:agent-run:stop',
  agentRunList: 'carbonide:agent-run:list',
  agentRunAccept: 'carbonide:agent-run:accept',
  agentRunDiscard: 'carbonide:agent-run:discard',
  agentRunUpdated: 'carbonide:agent-run:updated',
  skillsCheck: 'carbonide:skills:check',
  skillsAdd: 'carbonide:skills:add',
  skillsRemove: 'carbonide:skills:remove',
  skillsNotNow: 'carbonide:skills:not-now',
  mcpSave: 'carbonide:mcp:save',
  mcpEnable: 'carbonide:mcp:enable',
  mcpRemove: 'carbonide:mcp:remove',
  mcpSignIn: 'carbonide:mcp:sign-in',
  chatOptions: 'carbonide:chat:options',
  chatLimits: 'carbonide:chat:limits',
  chatSend: 'carbonide:chat:send',
  chatSteer: 'carbonide:chat:steer',
  chatControl: 'carbonide:chat:control',
  chatStop: 'carbonide:chat:stop',
  chatAnswer: 'carbonide:chat:answer',
  chatApp: 'carbonide:chat:app',
  chatCatalog: 'carbonide:chat:catalog',
  chatFolder: 'carbonide:chat:folder',
  chatAgents: 'carbonide:chat:agents',
  chatAgent: 'carbonide:chat:agent',
  chatRewind: 'carbonide:chat:rewind',
  workspace: 'carbonide:workspace',
  chatPickFiles: 'carbonide:chat:pick-files',
  chatEvent: 'carbonide:chat:event',
  filesDescribe: 'carbonide:files:describe',
  filesSave: 'carbonide:files:save',
  filesPick: 'carbonide:files:pick',
  filesExport: 'carbonide:files:export',
  filesPreview: 'carbonide:files:preview',
  filesStopPreview: 'carbonide:files:stop-preview',
  filesRemoveOld: 'carbonide:files:remove-old',
  threadsLoad: 'carbonide:threads:load',
  threadsSave: 'carbonide:threads:save',
  threadsFlush: 'carbonide:threads:flush',
  threadsTitle: 'carbonide:threads:title',
  terminalOpen: 'carbonide:terminal:open',
  terminalWrite: 'carbonide:terminal:write',
  terminalWriteBinary: 'carbonide:terminal:write-binary',
  terminalResize: 'carbonide:terminal:resize',
  terminalShown: 'carbonide:terminal:shown',
  terminalClose: 'carbonide:terminal:close',
  terminalLink: 'carbonide:terminal:link',
  terminalEvent: 'carbonide:terminal:event',
  terminalScreenReader: 'carbonide:terminal:screen-reader',
  terminalScreenReaderEvent: 'carbonide:terminal:screen-reader-changed',
  testsGet: 'carbonide:tests:get',
  testsRun: 'carbonide:tests:run',
  testsStop: 'carbonide:tests:stop',
  testsUpdated: 'carbonide:tests:updated',
  searchFind: 'carbonide:search:find',
  searchCancel: 'carbonide:search:cancel'
} as const

export type HeartbeatPayload = {
  at: number
  count: number
  /** The map that the host has, so the window only asks for one that it does not show yet. Null without a map. */
  graph?: GraphVersion | null
}

export type ProjectSnapshot = {
  root: string | null
  /** The folder that was at the path when the project was opened. */
  folder?: FolderIdentity | null
  /** The branch that is checked out. Null without git, for a detached HEAD, and until git has answered. */
  branch?: string | null
  /** The host did not answer, for example while it opens a project, so `root` does not say what is open. */
  unknown?: true
}

export type ProjectOpenResult =
  | { ok: true; root: string; folder?: FolderIdentity | null }
  | { ok: false; canceled: true }
  | { ok: false; canceled: false; error: string }

/** With a `warning`, the project is closed, but the next launch can open it again. */
export type ProjectCloseResult =
  | { ok: true; warning?: string }
  /** The person chose to keep what runs in the terminal. */
  | { ok: false; canceled: true }
  | { ok: false; canceled: false; error: string }

export type ProjectChangedEvent = {
  root: string
  paths: string[]
}

export type GraphFailedEvent = {
  root: string
  error: string
}

export type LayoutSetRequest = {
  canvas: string
  positions: LayoutPositions
}

export type WindowBounds = {
  x: number
  y: number
  width: number
  height: number
}

export type ChatSettings = {
  /** Styles Markdown while it is typed. The agent gets the typed text either way. */
  liveMarkdown: boolean
  /** What Send does while a turn runs. */
  followUp: 'queue' | 'steer'
  sendKey: 'enter' | 'mod-enter'
  /** The shortcuts that the user changed. One for Send counts instead of `sendKey`. */
  keys?: ChatKeyChanges
}

export const TOOL_DISPLAYS = ['all', 'hide-successful', 'hide-all', 'zen'] as const

/** Which tool calls the chat shows. Zen also hides everything but the last message of each turn. */
export type ToolDisplay = (typeof TOOL_DISPLAYS)[number]

/** How the chat is shown and announced. The model choices are in `ChatPreferences`. */
export type ChatViewPreferences = {
  toolDisplay: ToolDisplay
  /** Read each message of the agent to a screen reader. */
  announceMessages: boolean
  /** Read what the agent is doing now to a screen reader. */
  announceSteps: boolean
  /** Show the state of the turn in the window title. */
  titleStatus: boolean
}

/** How the changes of a run are shown. */
export type DiffViewPreferences = {
  layout: 'unified' | 'split'
  hideWhitespace: boolean
  /** Blue and orange in place of green and red. */
  colorblind: boolean
  /** Files start closed. */
  collapsed: boolean
}

export type CarbonideSettings = {
  theme: ThemeSettings
  appearance: AppearanceSettings
  /** How the composer behaves. The model choices are in `chat`. */
  composer: ChatSettings
  lastProjectPath: string | null
  recentProjects: string[]
  /** When each recent project was last opened, in milliseconds, by path. */
  projectsOpenedAt: Record<string, number>
  /** Where new project folders go. Null until the user chose a place. */
  newProjectsFolder: string | null
  windowBounds: WindowBounds | null
  chat: ChatPreferences
  chatView: ChatViewPreferences
  terminal: TerminalPreferences
  diffView: DiffViewPreferences
  /**
   * The mode a new chat of a project starts in, by project path. It is kept here and not in the project, so a
   * repository cannot give an agent more access.
   */
  permissionModes: Record<string, SavedPermissionMode>
  /** The projects whose agents start child threads without asking, by path, with the folder that the user allowed. */
  delegateApprovals: Record<string, FolderIdentity>
  /** The sizes of the panels and which ones are open, by project path. */
  panels: Record<string, PanelLayout>
  /** The servers that agent sessions get. Only `mcp` of the API changes them, and their secrets are not here. */
  mcpServers: SavedMcpServer[]
  /** The names of the skills that agents do not get, by project path. */
  hiddenSkills: Record<string, string[]>
}

/** A mode the user saved for one folder. Another folder that is put at the same path does not get it. */
export type SavedPermissionMode = {
  mode: PermissionMode
  folder: FolderIdentity
}

export type SettingsPatch = {
  /** Changes only the fields it has. */
  theme?: Partial<ThemeSettings>
  /** Changes only the fields it has. */
  appearance?: Partial<AppearanceSettings>
  composer?: Partial<ChatSettings>
  /** Replaces all of the saved chat preferences. */
  chat?: ChatPreferences
  /** Changes only the fields it has. */
  chatView?: Partial<ChatViewPreferences>
  /** Changes only the fields it has. */
  terminal?: Partial<TerminalPreferences>
  /** Changes only the fields it has. */
  diffView?: Partial<DiffViewPreferences>
  permissionMode?: { root: string } & SavedPermissionMode
  /** Null takes the approval of the project back. */
  delegateApproval?: { root: string; folder: FolderIdentity | null }
  /** Replaces the saved panels of one project. */
  panels?: { root: string; layout: PanelLayout }
  /** Replaces the hidden skills of one project. */
  hiddenSkills?: { root: string; names: string[] }
}

/** What the custom title bar can do with its window. */
export const WINDOW_ACTIONS = ['minimize', 'toggle-maximize', 'close'] as const
export type WindowAction = (typeof WINDOW_ACTIONS)[number]

/** What the Edit menu does in the field that has the focus. Only these methods of the page can be called. */
export const EDIT_ACTIONS = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'] as const
export type EditAction = (typeof EDIT_ACTIONS)[number]

export function isWindowAction(value: unknown): value is WindowAction {
  return (WINDOW_ACTIONS as readonly unknown[]).includes(value)
}

export function isEditAction(value: unknown): value is EditAction {
  return (EDIT_ACTIONS as readonly unknown[]).includes(value)
}

export type CarbonideApi = {
  appName: typeof APP_NAME
  /** The name that Node gives the system, such as `darwin`. */
  platform: string
  frame: {
    control: (action: WindowAction) => Promise<void>
    edit: (action: EditAction) => Promise<void>
    isMaximized: () => Promise<boolean>
    onMaximized: (listener: (maximized: boolean) => void) => () => void
  }
  host: {
    heartbeat: () => Promise<HeartbeatPayload>
    onHeartbeat: (listener: (payload: HeartbeatPayload) => void) => () => void
    /** A line for the console about the background process, for example why it crashed. */
    onNotice: (listener: (text: string) => void) => () => void
    /**
     * Ends the background process that `restartToken` names with every agent, and starts a new one once all of them are
     * gone. Ends nothing, and resolves with false, when another one has replaced it already.
     */
    restart: (restartToken: string) => Promise<boolean>
  }
  project: {
    open: () => Promise<ProjectOpenResult>
    openPath: (path: string) => Promise<ProjectOpenResult>
    /** Ends the agents of the open project, like opening another one does. The next launch shows the start screen. */
    close: () => Promise<ProjectCloseResult>
    get: () => Promise<ProjectSnapshot>
    recents: () => Promise<string[]>
    onChanged: (listener: (event: ProjectChangedEvent) => void) => () => void
  }
  start: StartApi
  /** Adds and removes Claude, Codex and Cursor. */
  agents: AgentsApi
  graph: {
    get: () => Promise<GraphSnapshot | null>
    /** The parts of one page, by its id in the graph. Null when the open project has no such page. */
    parts: (page: string) => Promise<PagePartsAnswer | null>
    onUpdated: (listener: (snapshot: GraphSnapshot) => void) => () => void
    onFailed: (listener: (event: GraphFailedEvent) => void) => () => void
    /** Says that the map of the project at `root` is on the screen. */
    drawn: (root: string) => void
  }
  briefs: {
    get: () => Promise<BriefSnapshot | null>
    /**
     * Says that this line of a card still fits its code. `revision` and `hostId` are those of the briefs in the window.
     * Refused when newer briefs, newer code or another line are there by now, or when another background process runs,
     * which counts its revisions from the start again.
     */
    confirm: (root: string, id: string, line: string, revision: number, hostId: string) => Promise<BriefConfirmResult>
    onUpdated: (listener: (snapshot: BriefSnapshot) => void) => () => void
  }
  skills: SkillsApi
  mcp: McpApi
  layout: {
    get: (root: string) => Promise<LayoutLoad>
    set: (root: string, canvas: string, positions: LayoutPositions) => Promise<LayoutLoad>
  }
  settings: {
    get: () => Promise<CarbonideSettings>
    set: (patch: SettingsPatch) => Promise<CarbonideSettings>
  }
  theme: ThemeApi
  agentRun: {
    start: () => Promise<AgentRunStartResult>
    stop: (runId: string) => Promise<AgentRunActionResult>
    list: () => Promise<AgentRunList>
    accept: (runId: string) => Promise<AgentRunActionResult>
    /**
     * `copyQuestionShown` says that the window shows the question about the kept copy. Without it, the host asks.
     * `discardToken` came with the warning in the window. The host warns again when it is not the current one.
     */
    discard: (
      runId: string,
      copyQuestionShown?: boolean,
      discardToken?: string
    ) => Promise<AgentRunActionResult>
    onUpdated: (listener: (list: AgentRunList) => void) => () => void
  }
  chat: ChatApi
  /** The changes and the files of a run. */
  workspace: WorkspaceApi
  threads: ThreadsApi
  files: FilesApi
  terminal: TerminalApi
  tests: TestsApi
  /** Finds text in the files of the open project. */
  search: SearchApi
  app: {
    about: () => Promise<void>
  }
}

export const HOST_MESSAGE = {
  request: 'carbonide.host.request',
  response: 'carbonide.host.response',
  event: 'carbonide.host.event',
  /** Sent to the host process itself, not over its port. */
  shutdown: 'carbonide.host.shutdown',
  /** Sent by the host process itself, not over its port: the agent processes that run now. */
  processes: 'carbonide.host.processes'
} as const

export type HostRequest =
  | { id: string; type: 'heartbeat' }
  | { id: string; type: 'project.open'; path: string; deadline?: number }
  | { id: string; type: 'project.get' }
  | { id: string; type: 'project.close' }
  | { id: string; type: 'graph.get' }
  | { id: string; type: 'graph.parts'; page: string }
  | { id: string; type: 'briefs.get' }
  | { id: string; type: 'briefs.confirm'; root: string; node: string; line: string; revision: number; hostId: string }
  | ({ id: string } & SkillsHostRequest)
  | ({ id: string } & SearchHostRequest)
  | { id: string; type: 'agent-run.start' }
  | { id: string; type: 'agent-run.stop'; runId: string }
  | { id: string; type: 'agent-run.list' }
  | { id: string; type: 'agent-run.accept'; runId: string }
  | {
      id: string
      type: 'agent-run.discard'
      runId: string
      copyQuestionShown?: boolean
      discardToken?: string
    }
  | { id: string; type: 'chat.options' }
  | { id: string; type: 'chat.sign-in'; provider: VendorProvider }
  | { id: string; type: 'chat.cancel-sign-in'; provider: VendorProvider }
  | ({ id: string; type: 'chat.limits' } & ChatLimitsRequest)
  | ({ id: string; type: 'chat.send' } & ChatSendRequest)
  | ({ id: string; type: 'chat.steer' } & ChatSteerRequest)
  | ({ id: string; type: 'chat.control' } & ChatControlRequest)
  | { id: string; type: 'chat.catalog'; root: string }
  | { id: string; type: 'chat.folder'; root: string; folder: string; limit: number }
  | { id: string; type: 'chat.stop'; chatId: string }
  | ({ id: string; type: 'chat.answer' } & ChatAnswerRequest)
  | ({ id: string; type: 'chat.app' } & ChatAppRequest)
  | { id: string; type: 'chat.agent'; chatId: string }
  | ({ id: string; type: 'chat.rewind' } & ChatRewindRequest)
  | { id: string; type: 'workspace'; call: WorkspaceCall }
  /** Answers `chat.setup-wanted` and has its id. Null when the settings could not be read. */
  | { id: string; type: 'chat.setup'; setup: ChatSetup | null }
  | { id: string; type: 'adapter.list' }
  | ({ id: string; type: 'adapter.start' } & AdapterStartRequest)
  | ({ id: string; type: 'adapter.resume' } & AdapterResumeRequest)
  | {
      id: string
      type: 'adapter.steer'
      sessionId: string
      text: string
      attachments?: AdapterAttachment[]
    }
  | { id: string; type: 'adapter.control'; sessionId: string; control: AdapterControl }
  | { id: string; type: 'adapter.compact'; sessionId: string }
  | { id: string; type: 'adapter.rewind'; sessionId: string; checkpointId: string }
  | { id: string; type: 'adapter.cancel'; sessionId: string }
  | {
      id: string
      type: 'adapter.permission'
      sessionId: string
      requestId: string
      decision: PermissionDecision
    }
  | { id: string; type: 'adapter.question'; sessionId: string; requestId: string; answer: string }

export type HostResponse =
  | { id: string; type: 'heartbeat'; payload: HeartbeatPayload }
  /** `canonicalRoot` is where `root` led when the project was opened. A link can lead elsewhere since then. */
  | { id: string; type: 'project.opened'; root: string; canonicalRoot: string; folder: FolderIdentity | null }
  | { id: string; type: 'project.rejected'; error: string; code?: string }
  | {
      id: string
      type: 'project.state'
      root: string | null
      canonicalRoot: string | null
      folder: FolderIdentity | null
      branch: string | null
    }
  | { id: string; type: 'project.closed' }
  | { id: string; type: 'graph.state'; snapshot: GraphSnapshot | null }
  | { id: string; type: 'graph.parts'; answer: PagePartsAnswer | null }
  | { id: string; type: 'briefs.state'; snapshot: BriefSnapshot | null }
  | { id: string; type: 'briefs.confirmed'; result: BriefConfirmResult }
  | { id: string; type: 'skills.state'; state: SkillsState | SkillsRefusal | null }
  | { id: string; type: 'skills.done'; result: SkillsResult }
  | { id: string; type: 'search.done'; result: SearchResult }
  | { id: string; type: 'agent-run.started'; run: AgentRunSnapshot }
  | {
      id: string
      type: 'agent-run.rejected'
      error: string
      asksAboutCopy?: boolean
      asksToRestart?: boolean
      discardToken?: string
    }
  | { id: string; type: 'agent-run.state'; runs: AgentRunSnapshot[]; unreadable: string[] | null }
  | { id: string; type: 'agent-run.updated'; run: AgentRunSnapshot }
  | { id: string; type: 'agent-run.accepted'; run: AgentRunSnapshot | null; changed: string[] }
  | { id: string; type: 'agent-run.discarded' }
  | { id: string; type: 'chat.done'; result: ChatSendResult }
  | { id: string; type: 'chat.rewound'; result: ChatRewindResult }
  | { id: string; type: 'workspace'; result: WorkspaceResult }
  | { id: string; type: 'chat.app-done'; result: ChatAppResult }
  | { id: string; type: 'chat.cataloged'; catalog: ChatCatalog }
  | { id: string; type: 'chat.folder'; listing: FolderListing }
  /** The catalog or the folder was not read. An empty one would say that there is nothing in it. */
  | { id: string; type: 'chat.catalog-rejected'; error: string }
  | { id: string; type: 'chat.agent'; result: ChatAgentResult }
  | { id: string; type: 'chat.options'; adapters: AdapterDescriptor[] }
  | { id: string; type: 'chat.signed-in'; result: AgentResult }
  | { id: string; type: 'chat.limits'; windows: AdapterUsageWindow[] }
  | { id: string; type: 'adapter.listed'; adapters: AdapterDescriptor[] }
  | { id: string; type: 'adapter.started'; sessionId: string }
  | { id: string; type: 'adapter.rejected'; error: string }
  | { id: string; type: 'adapter.cancelled' }
  | { id: string; type: 'adapter.answered' }
  | { id: string; type: 'adapter.steered' }
  | { id: string; type: 'adapter.controlled' }
  | { id: string; type: 'adapter.rewound' }

export type HostEvent =
  | { type: 'heartbeat'; payload: HeartbeatPayload }
  | { type: 'project.changed'; payload: ProjectChangedEvent }
  /** A project is being opened, so its first map comes after this. A reload does not send it. */
  | { type: 'graph.opening' }
  | { type: 'graph.updated'; payload: GraphSnapshot }
  | { type: 'graph.failed'; payload: GraphFailedEvent }
  | { type: 'briefs.updated'; payload: BriefSnapshot }
  | { type: 'agent-run.updated'; payload: AgentRunList }
  | { type: 'chat.event'; payload: ChatEvent }
  /** The host starts work without a message of the user, and only the main process can renew a login for it. */
  | { type: 'chat.setup-wanted'; payload: { id: string; root: string } }
  /** An event of a session that no chat owns. */
  | { type: 'adapter.event'; payload: AdapterEvent }

export const DEFAULT_CHAT_SETTINGS: ChatSettings = { liveMarkdown: true, followUp: 'queue', sendKey: 'enter' }

export const DEFAULT_CHAT_VIEW: ChatViewPreferences = {
  toolDisplay: 'all',
  announceMessages: false,
  announceSteps: false,
  titleStatus: false
}

export const DEFAULT_DIFF_VIEW: DiffViewPreferences = {
  layout: 'unified',
  hideWhitespace: false,
  colorblind: false,
  collapsed: false
}

export const DEFAULT_SETTINGS: CarbonideSettings = {
  theme: DEFAULT_THEME_SETTINGS,
  appearance: DEFAULT_APPEARANCE,
  composer: DEFAULT_CHAT_SETTINGS,
  lastProjectPath: null,
  recentProjects: [],
  projectsOpenedAt: {},
  newProjectsFolder: null,
  windowBounds: null,
  chat: DEFAULT_CHAT_PREFERENCES,
  chatView: DEFAULT_CHAT_VIEW,
  terminal: DEFAULT_TERMINAL_PREFERENCES,
  diffView: DEFAULT_DIFF_VIEW,
  permissionModes: {},
  delegateApprovals: {},
  panels: {},
  mcpServers: [],
  hiddenSkills: {}
}

export const MAX_RECENT_PROJECTS = 8

/** Keeps the fields that are valid. */
export function readChatView(value: unknown): Partial<ChatViewPreferences> {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<ChatViewPreferences>
  const read: Partial<ChatViewPreferences> = {}
  if (raw.toolDisplay && TOOL_DISPLAYS.includes(raw.toolDisplay)) {
    read.toolDisplay = raw.toolDisplay
  }
  for (const key of ['announceMessages', 'announceSteps', 'titleStatus'] as const) {
    if (typeof raw[key] === 'boolean') {
      read[key] = raw[key]
    }
  }
  return read
}

/** Keeps the fields that are valid. */
export function readDiffView(value: unknown): Partial<DiffViewPreferences> {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<DiffViewPreferences>
  const read: Partial<DiffViewPreferences> = {}
  if (raw.layout === 'unified' || raw.layout === 'split') {
    read.layout = raw.layout
  }
  for (const key of ['hideWhitespace', 'colorblind', 'collapsed'] as const) {
    if (typeof raw[key] === 'boolean') {
      read[key] = raw[key]
    }
  }
  return read
}

export function isSavedPermissionMode(value: unknown): value is SavedPermissionMode {
  const { mode, folder } = (value && typeof value === 'object' ? value : {}) as Partial<SavedPermissionMode>
  return isPermissionMode(mode) && isFolderIdentity(folder)
}

function readPermissionModes(value: unknown): Record<string, SavedPermissionMode> {
  const entries: Array<[string, unknown]> = value && typeof value === 'object' ? Object.entries(value) : []
  return Object.fromEntries(
    entries.filter((entry): entry is [string, SavedPermissionMode] => isSavedPermissionMode(entry[1]))
  )
}

function readDelegateApprovals(value: unknown): Record<string, FolderIdentity> {
  const entries: Array<[string, unknown]> = value && typeof value === 'object' ? Object.entries(value) : []
  return Object.fromEntries(entries.filter((entry): entry is [string, FolderIdentity] => isFolderIdentity(entry[1])))
}

function readTimes(value: unknown): Record<string, number> {
  const entries: Array<[string, unknown]> = value && typeof value === 'object' ? Object.entries(value) : []
  return Object.fromEntries(entries.filter((entry): entry is [string, number] => Number.isFinite(entry[1])))
}

export function isHeartbeatPayload(value: unknown): value is HeartbeatPayload {
  if (!value || typeof value !== 'object') {
    return false
  }
  const payload = value as HeartbeatPayload
  return (
    typeof payload.at === 'number' &&
    Number.isFinite(payload.at) &&
    typeof payload.count === 'number' &&
    Number.isInteger(payload.count) &&
    payload.count >= 0 &&
    (payload.graph === undefined || payload.graph === null || isGraphVersion(payload.graph))
  )
}

export function isProjectChangedEvent(value: unknown): value is ProjectChangedEvent {
  if (!value || typeof value !== 'object') {
    return false
  }
  const event = value as ProjectChangedEvent
  return (
    typeof event.root === 'string' &&
    event.root.length > 0 &&
    Array.isArray(event.paths) &&
    event.paths.every((path) => typeof path === 'string')
  )
}

export function isGraphFailedEvent(value: unknown): value is GraphFailedEvent {
  if (!value || typeof value !== 'object') {
    return false
  }
  const event = value as GraphFailedEvent
  return typeof event.root === 'string' && event.root.length > 0 && typeof event.error === 'string'
}

export { isBriefSnapshot, isGraphSnapshot, isLayoutPositions }

export function isAgentRunId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isAbsoluteProjectPath(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.startsWith('/')
}

export type FolderRequest = { root: string; folder: string; limit: number }

export function isFolderRequest(value: { [Key in keyof FolderRequest]: unknown }): value is FolderRequest {
  const { root, folder, limit } = value
  return (
    typeof root === 'string' &&
    root.length > 0 &&
    typeof folder === 'string' &&
    Number.isSafeInteger(limit) &&
    (limit as number) > 0
  )
}

export function isChatHostRequest(value: unknown): value is Extract<HostRequest, { type: `chat.${string}` }> {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as HostRequest
  return (
    request.type === 'chat.options' ||
    ((request.type === 'chat.sign-in' || request.type === 'chat.cancel-sign-in') && isVendorProvider(request.provider)) ||
    (request.type === 'chat.limits' && isModelChoice(request)) ||
    (request.type === 'chat.send' && isChatSendRequest(request)) ||
    (request.type === 'chat.steer' && isChatSteerRequest(request)) ||
    (request.type === 'chat.control' && isChatControlRequest(request)) ||
    (request.type === 'chat.catalog' && typeof request.root === 'string' && request.root.length > 0) ||
    (request.type === 'chat.folder' && isFolderRequest(request)) ||
    ((request.type === 'chat.stop' || request.type === 'chat.agent') && isChatId(request.chatId)) ||
    (request.type === 'chat.answer' && isChatAnswerRequest(request)) ||
    (request.type === 'chat.rewind' && isChatRewindRequest(request)) ||
    (request.type === 'chat.app' && isChatAppRequest(request)) ||
    (request.type === 'chat.setup' && (request.setup === null || isChatSetup(request.setup)))
  )
}

export function isAdapterHostRequest(value: unknown): value is Extract<
  HostRequest,
  { type: `adapter.${string}` }
> {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as HostRequest
  if (typeof request.id !== 'string' || request.id.length === 0) {
    return false
  }
  if (request.type === 'adapter.list') {
    return true
  }
  if (request.type === 'adapter.start') {
    return (
      isAdapterProvider(request.provider) &&
      typeof request.cwd === 'string' &&
      request.cwd.length > 0 &&
      typeof request.prompt === 'string' &&
      isPermissionMode(request.permissionMode) &&
      isAdapterTurnOptions(request) &&
      // Claude has a fixed set of levels. The other vendors name their own.
      (request.provider !== 'claude' || request.effort === undefined || isAdapterEffort(request.effort)) &&
      (request.mcpServers === undefined || isAdapterMcpServers(request.mcpServers)) &&
      (request.trustProject === undefined || typeof request.trustProject === 'boolean')
    )
  }
  if (request.type === 'adapter.resume') {
    return (
      typeof request.sessionId === 'string' &&
      request.sessionId.length > 0 &&
      typeof request.prompt === 'string' &&
      (request.permissionMode === undefined || isPermissionMode(request.permissionMode)) &&
      isAdapterTurnOptions(request)
    )
  }
  if (request.type === 'adapter.steer') {
    return (
      typeof request.sessionId === 'string' &&
      request.sessionId.length > 0 &&
      typeof request.text === 'string' &&
      isAdapterTurnOptions({ attachments: request.attachments })
    )
  }
  if (request.type === 'adapter.control') {
    return typeof request.sessionId === 'string' && request.sessionId.length > 0 && isAdapterControl(request.control)
  }
  if (request.type === 'adapter.cancel' || request.type === 'adapter.compact') {
    return typeof request.sessionId === 'string' && request.sessionId.length > 0
  }
  if (request.type === 'adapter.rewind') {
    return (
      typeof request.sessionId === 'string' &&
      request.sessionId.length > 0 &&
      typeof request.checkpointId === 'string' &&
      request.checkpointId.length > 0
    )
  }
  if (request.type === 'adapter.permission') {
    return (
      typeof request.sessionId === 'string' &&
      request.sessionId.length > 0 &&
      typeof request.requestId === 'string' &&
      request.requestId.length > 0 &&
      isPermissionDecision(request.decision)
    )
  }
  return (
    request.type === 'adapter.question' &&
    typeof request.sessionId === 'string' &&
    request.sessionId.length > 0 &&
    typeof request.requestId === 'string' &&
    request.requestId.length > 0 &&
    typeof request.answer === 'string'
  )
}

export function rememberRecentProject(recents: string[], path: string): string[] {
  const next = [path, ...recents.filter((entry) => entry !== path)]
  return next.slice(0, MAX_RECENT_PROJECTS)
}

/** Keeps only valid values, so neither a patch nor an edited file can store anything else. */
export function parseChatSettings(value: unknown): Partial<ChatSettings> {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<ChatSettings>
  return {
    ...(typeof raw.liveMarkdown === 'boolean' ? { liveMarkdown: raw.liveMarkdown } : {}),
    ...(raw.followUp === 'queue' || raw.followUp === 'steer' ? { followUp: raw.followUp } : {}),
    ...(raw.sendKey === 'enter' || raw.sendKey === 'mod-enter' ? { sendKey: raw.sendKey } : {}),
    ...(raw.keys && typeof raw.keys === 'object' ? { keys: parseChatKeys(raw.keys) } : {})
  }
}

export function parseSettings(value: unknown): CarbonideSettings {
  if (!value || typeof value !== 'object') {
    return { ...DEFAULT_SETTINGS, recentProjects: [] }
  }

  const raw = value as Partial<CarbonideSettings>
  const bounds = raw.windowBounds
  const windowBounds =
    bounds &&
    typeof bounds === 'object' &&
    typeof bounds.x === 'number' &&
    typeof bounds.y === 'number' &&
    typeof bounds.width === 'number' &&
    typeof bounds.height === 'number'
      ? {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height
        }
      : null

  return {
    // Older versions saved one name here, `graphite` or `docs`. It becomes the default.
    theme: { ...DEFAULT_THEME_SETTINGS, ...parseThemeSettings(raw.theme) },
    appearance: { ...DEFAULT_APPEARANCE, ...parseAppearance(raw.appearance) },
    composer: { ...DEFAULT_CHAT_SETTINGS, ...parseChatSettings(raw.composer) },
    lastProjectPath:
      typeof raw.lastProjectPath === 'string' && raw.lastProjectPath.length > 0
        ? raw.lastProjectPath
        : null,
    recentProjects: Array.isArray(raw.recentProjects)
      ? raw.recentProjects.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      : [],
    projectsOpenedAt: readTimes(raw.projectsOpenedAt),
    newProjectsFolder:
      typeof raw.newProjectsFolder === 'string' && raw.newProjectsFolder.length > 0 ? raw.newProjectsFolder : null,
    windowBounds,
    chat: parseChatPreferences(raw.chat),
    chatView: { ...DEFAULT_CHAT_VIEW, ...readChatView(raw.chatView) },
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES, ...readTerminalPreferences(raw.terminal) },
    diffView: { ...DEFAULT_DIFF_VIEW, ...readDiffView(raw.diffView) },
    permissionModes: readPermissionModes(raw.permissionModes),
    delegateApprovals: readDelegateApprovals(raw.delegateApprovals),
    panels: parsePanels(raw.panels),
    mcpServers: parseMcpServers(raw.mcpServers),
    hiddenSkills: parseHiddenSkills(raw.hiddenSkills)
  }
}
