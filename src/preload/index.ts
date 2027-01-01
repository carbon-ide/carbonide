import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  IPC_CHANNELS,
  type BriefSnapshot,
  type AgentRunList,
  type CarbonideApi,
  type ChatEvent,
  type GraphFailedEvent,
  type GraphSnapshot,
  type HeartbeatPayload,
  type LayoutPositions,
  type ProjectChangedEvent,
  type SettingsPatch
} from '../shared/ipc'
import type { AgentState } from '../shared/agents'
import { APP_NAME } from '../shared/shell'
import type { SkillApproval } from '../shared/skills'
import type { CloneProgress } from '../shared/start'
import type { TerminalEvent } from '../shared/terminal'
import type { TestRun } from '../shared/tests'
import type { ThemeState } from '../shared/themes'
import type { ThreadsSaved } from '../shared/threads'
import { WORKSPACE_METHODS, type WorkspaceApi, type WorkspaceRequest } from '../shared/workspace'

export type { CarbonideApi }

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrapped = (_event: unknown, payload: T): void => {
    listener(payload)
  }
  ipcRenderer.on(channel, wrapped)
  return () => {
    ipcRenderer.removeListener(channel, wrapped)
  }
}

export function createCarbonideApi(): CarbonideApi {
  return {
    appName: APP_NAME,
    platform: process.platform,
    frame: {
      control: (action) => ipcRenderer.invoke(IPC_CHANNELS.frameControl, action),
      edit: (action) => ipcRenderer.invoke(IPC_CHANNELS.frameEdit, action),
      isMaximized: () => ipcRenderer.invoke(IPC_CHANNELS.frameMaximized),
      onMaximized: (listener) => subscribe<boolean>(IPC_CHANNELS.frameMaximizedEvent, listener)
    },
    host: {
      heartbeat: () => ipcRenderer.invoke(IPC_CHANNELS.hostHeartbeat) as Promise<HeartbeatPayload>,
      onHeartbeat: (listener) => subscribe(IPC_CHANNELS.hostHeartbeatEvent, listener),
      onNotice: (listener) => subscribe(IPC_CHANNELS.hostNotice, listener),
      restart: (restartToken: string) => ipcRenderer.invoke(IPC_CHANNELS.hostRestart, restartToken)
    },
    project: {
      open: () => ipcRenderer.invoke(IPC_CHANNELS.projectOpen),
      openPath: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.projectOpenPath, path),
      close: () => ipcRenderer.invoke(IPC_CHANNELS.projectClose),
      get: () => ipcRenderer.invoke(IPC_CHANNELS.projectGet),
      recents: () => ipcRenderer.invoke(IPC_CHANNELS.recentsGet),
      onChanged: (listener) => subscribe<ProjectChangedEvent>(IPC_CHANNELS.projectChanged, listener)
    },
    start: {
      recents: () => ipcRenderer.invoke(IPC_CHANNELS.startRecents),
      forget: (path) => ipcRenderer.invoke(IPC_CHANNELS.startForget, path),
      folder: () => ipcRenderer.invoke(IPC_CHANNELS.startFolder),
      pickFolder: () => ipcRenderer.invoke(IPC_CHANNELS.startPickFolder),
      plan: (name) => ipcRenderer.invoke(IPC_CHANNELS.startPlan, name),
      create: (path) => ipcRenderer.invoke(IPC_CHANNELS.startCreate, path),
      clone: (address, path) => ipcRenderer.invoke(IPC_CHANNELS.startClone, address, path),
      cancelClone: () => ipcRenderer.invoke(IPC_CHANNELS.startCancelClone),
      onCloneProgress: (listener) => subscribe<CloneProgress>(IPC_CHANNELS.startCloneProgress, listener),
      sample: () => ipcRenderer.invoke(IPC_CHANNELS.startSample),
      // Only a file that the user dropped has a path, so the page cannot name a folder by itself.
      openDropped: (file) => ipcRenderer.invoke(IPC_CHANNELS.startOpenDropped, webUtils.getPathForFile(file))
    },
    agents: {
      list: () => ipcRenderer.invoke(IPC_CHANNELS.agentsList),
      offer: (provider) => ipcRenderer.invoke(IPC_CHANNELS.agentsOffer, provider),
      add: (provider, useOwn) => ipcRenderer.invoke(IPC_CHANNELS.agentsAdd, provider, useOwn),
      cancel: (provider) => ipcRenderer.invoke(IPC_CHANNELS.agentsCancel, provider),
      remove: (provider) => ipcRenderer.invoke(IPC_CHANNELS.agentsRemove, provider),
      signIn: (provider) => ipcRenderer.invoke(IPC_CHANNELS.agentsSignIn, provider),
      cancelSignIn: (provider) => ipcRenderer.invoke(IPC_CHANNELS.agentsCancelSignIn, provider),
      openTerms: (provider) => ipcRenderer.invoke(IPC_CHANNELS.agentsTerms, provider),
      onUpdated: (listener) => subscribe<AgentState[]>(IPC_CHANNELS.agentsUpdated, listener)
    },
    graph: {
      get: () => ipcRenderer.invoke(IPC_CHANNELS.graphGet),
      parts: (page) => ipcRenderer.invoke(IPC_CHANNELS.graphParts, page),
      onUpdated: (listener) => subscribe<GraphSnapshot>(IPC_CHANNELS.graphUpdated, listener),
      onFailed: (listener) => subscribe<GraphFailedEvent>(IPC_CHANNELS.graphFailed, listener),
      drawn: (root) => ipcRenderer.send(IPC_CHANNELS.graphDrawn, root)
    },
    briefs: {
      get: () => ipcRenderer.invoke(IPC_CHANNELS.briefsGet),
      confirm: (root: string, id: string, line: string, revision: number, hostId: string) =>
        ipcRenderer.invoke(IPC_CHANNELS.briefsConfirm, root, id, line, revision, hostId),
      onUpdated: (listener) => subscribe<BriefSnapshot>(IPC_CHANNELS.briefsUpdated, listener)
    },
    skills: {
      check: (root: string) => ipcRenderer.invoke(IPC_CHANNELS.skillsCheck, root),
      add: (root: string, folder: string, changes: SkillApproval[]) =>
        ipcRenderer.invoke(IPC_CHANNELS.skillsAdd, root, folder, changes),
      remove: (root: string, folder: string, changes: SkillApproval[]) =>
        ipcRenderer.invoke(IPC_CHANNELS.skillsRemove, root, folder, changes),
      notNow: (folder: string, version: number) => ipcRenderer.invoke(IPC_CHANNELS.skillsNotNow, folder, version)
    },
    mcp: {
      save: (input) => ipcRenderer.invoke(IPC_CHANNELS.mcpSave, input),
      enable: (name, enabled) => ipcRenderer.invoke(IPC_CHANNELS.mcpEnable, name, enabled),
      remove: (name) => ipcRenderer.invoke(IPC_CHANNELS.mcpRemove, name),
      signIn: (name) => ipcRenderer.invoke(IPC_CHANNELS.mcpSignIn, name)
    },
    layout: {
      get: (root: string) => ipcRenderer.invoke(IPC_CHANNELS.layoutGet, root),
      set: (root: string, canvas: string, positions: LayoutPositions) =>
        ipcRenderer.invoke(IPC_CHANNELS.layoutSet, root, canvas, positions)
    },
    settings: {
      get: () => ipcRenderer.invoke(IPC_CHANNELS.settingsGet),
      set: (patch: SettingsPatch) => ipcRenderer.invoke(IPC_CHANNELS.settingsSet, patch)
    },
    theme: {
      current: () => ipcRenderer.sendSync(IPC_CHANNELS.themeCurrent) as ThemeState,
      onUpdated: (listener) => subscribe<ThemeState>(IPC_CHANNELS.themeUpdated, listener),
      onFilesChanged: (listener) => subscribe<void>(IPC_CHANNELS.themeFilesChanged, listener),
      setUnsaved: (unsaved) => ipcRenderer.send(IPC_CHANNELS.themeUnsaved, unsaved),
      create: () => ipcRenderer.invoke(IPC_CHANNELS.themeCreate),
      read: (id) => ipcRenderer.invoke(IPC_CHANNELS.themeRead, id),
      save: (id, text, base) => ipcRenderer.invoke(IPC_CHANNELS.themeSave, id, text, base),
      share: (id) => ipcRenderer.invoke(IPC_CHANNELS.themeShare, id),
      openFolder: () => ipcRenderer.invoke(IPC_CHANNELS.themeOpenFolder),
      listVsCode: () => ipcRenderer.invoke(IPC_CHANNELS.themeListVsCode),
      addVsCode: (key) => ipcRenderer.invoke(IPC_CHANNELS.themeAddVsCode, key)
    },
    agentRun: {
      start: () => ipcRenderer.invoke(IPC_CHANNELS.agentRunStart),
      stop: (runId: string) => ipcRenderer.invoke(IPC_CHANNELS.agentRunStop, runId),
      list: () => ipcRenderer.invoke(IPC_CHANNELS.agentRunList),
      accept: (runId: string) => ipcRenderer.invoke(IPC_CHANNELS.agentRunAccept, runId),
      discard: (runId: string, copyQuestionShown?: boolean, discardToken?: string) =>
        ipcRenderer.invoke(IPC_CHANNELS.agentRunDiscard, runId, copyQuestionShown, discardToken),
      onUpdated: (listener) => subscribe<AgentRunList>(IPC_CHANNELS.agentRunUpdated, listener)
    },
    chat: {
      options: () => ipcRenderer.invoke(IPC_CHANNELS.chatOptions),
      limits: (request) => ipcRenderer.invoke(IPC_CHANNELS.chatLimits, request),
      send: (request) => ipcRenderer.invoke(IPC_CHANNELS.chatSend, request),
      steer: (request) => ipcRenderer.invoke(IPC_CHANNELS.chatSteer, request),
      control: (request) => ipcRenderer.invoke(IPC_CHANNELS.chatControl, request),
      stop: (chatId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatStop, chatId),
      answer: (request) => ipcRenderer.invoke(IPC_CHANNELS.chatAnswer, request),
      app: (request) => ipcRenderer.invoke(IPC_CHANNELS.chatApp, request),
      catalog: (root: string) => ipcRenderer.invoke(IPC_CHANNELS.chatCatalog, root),
      folder: (root: string, folder: string, limit: number) =>
        ipcRenderer.invoke(IPC_CHANNELS.chatFolder, root, folder, limit),
      agents: () => ipcRenderer.invoke(IPC_CHANNELS.chatAgents),
      agent: (chatId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatAgent, chatId),
      rewind: (request) => ipcRenderer.invoke(IPC_CHANNELS.chatRewind, request),
      pickFiles: () => ipcRenderer.invoke(IPC_CHANNELS.chatPickFiles),
      onEvent: (listener) => subscribe<ChatEvent>(IPC_CHANNELS.chatEvent, listener)
    },
    workspace:Object.fromEntries(
      WORKSPACE_METHODS.map((method) => [
        method,
        (request: WorkspaceRequest) => ipcRenderer.invoke(IPC_CHANNELS.workspace, { method, request })
      ])
    ) as WorkspaceApi,
    files: {
      // A page no longer sees the path of a dropped file, so only the preload can ask for it.
      pathFor: (file) => webUtils.getPathForFile(file),
      describe: (paths: string[]) => ipcRenderer.invoke(IPC_CHANNELS.filesDescribe, paths),
      save: (name: string, data: Uint8Array) => ipcRenderer.invoke(IPC_CHANNELS.filesSave, name, data),
      pick: (what) => ipcRenderer.invoke(IPC_CHANNELS.filesPick, what),
      export: (name: string, data: string) => ipcRenderer.invoke(IPC_CHANNELS.filesExport, name, data),
      preview: (request) => ipcRenderer.invoke(IPC_CHANNELS.filesPreview, request),
      stopPreview: (id) => ipcRenderer.invoke(IPC_CHANNELS.filesStopPreview, id),
      removeOld: (stashed) => ipcRenderer.invoke(IPC_CHANNELS.filesRemoveOld, stashed)
    },
    threads: {
      load: (root: string) => ipcRenderer.invoke(IPC_CHANNELS.threadsLoad, root),
      save: (key, change) => ipcRenderer.invoke(IPC_CHANNELS.threadsSave, key, change),
      // The page is gone before an answer to `invoke` would arrive.
      flush: (key, change) => ipcRenderer.sendSync(IPC_CHANNELS.threadsFlush, key, change) as ThreadsSaved,
      title: (prompt: string) => ipcRenderer.invoke(IPC_CHANNELS.threadsTitle, prompt)
    },
    terminal: {
      open: (root, size) => ipcRenderer.invoke(IPC_CHANNELS.terminalOpen, root, size),
      write: (id, text) => ipcRenderer.invoke(IPC_CHANNELS.terminalWrite, id, text),
      writeBinary: (id, bytes) => ipcRenderer.invoke(IPC_CHANNELS.terminalWriteBinary, id, bytes),
      resize: (id, size) => ipcRenderer.invoke(IPC_CHANNELS.terminalResize, id, size),
      shown: (id, characters) => ipcRenderer.invoke(IPC_CHANNELS.terminalShown, id, characters),
      close: (id, force) => ipcRenderer.invoke(IPC_CHANNELS.terminalClose, id, force),
      openLink: (url) => ipcRenderer.invoke(IPC_CHANNELS.terminalLink, url),
      onEvent: (listener) => subscribe<TerminalEvent>(IPC_CHANNELS.terminalEvent, listener),
      screenReader: () => ipcRenderer.invoke(IPC_CHANNELS.terminalScreenReader),
      onScreenReader: (listener) => subscribe<boolean>(IPC_CHANNELS.terminalScreenReaderEvent, listener)
    },
    tests: {
      get: (root) => ipcRenderer.invoke(IPC_CHANNELS.testsGet, root),
      run: (root) => ipcRenderer.invoke(IPC_CHANNELS.testsRun, root),
      stop: () => ipcRenderer.invoke(IPC_CHANNELS.testsStop),
      onUpdated: (listener) => subscribe<{ root: string; run: TestRun }>(IPC_CHANNELS.testsUpdated, listener)
    },
    search: {
      find: (request) => ipcRenderer.invoke(IPC_CHANNELS.searchFind, request),
      cancel: () => ipcRenderer.invoke(IPC_CHANNELS.searchCancel)
    },
    app: {
      about: () => ipcRenderer.invoke(IPC_CHANNELS.appAbout)
    }
  }
}

export function exposeCarbonideApi(
  contextIsolated: boolean,
  expose: typeof contextBridge.exposeInMainWorld = contextBridge.exposeInMainWorld,
  api: CarbonideApi = createCarbonideApi()
): void {
  if (!contextIsolated) {
    throw new Error('Carbonide requires context isolation')
  }

  expose('carbonide', api)
}

if (typeof process.contextIsolated === 'boolean') {
  exposeCarbonideApi(process.contextIsolated)
}
