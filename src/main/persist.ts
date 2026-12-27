import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_SETTINGS,
  parseSettings,
  rememberRecentProject,
  type CarbonideSettings,
  type SettingsPatch,
  type WindowBounds
} from '../shared/ipc'
import type { SavedMcpServer } from '../shared/mcp'

export function settingsPath(userDataDir: string): string {
  return join(userDataDir, 'carbonide-state.json')
}

export function readSettings(userDataDir: string): CarbonideSettings {
  try {
    const text = readFileSync(settingsPath(userDataDir), 'utf8')
    return parseSettings(JSON.parse(text) as unknown)
  } catch {
    return { ...DEFAULT_SETTINGS, recentProjects: [] }
  }
}

export function writeSettings(userDataDir: string, settings: CarbonideSettings): void {
  const filePath = settingsPath(userDataDir)
  mkdirSync(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.tmp`
  writeFileSync(tempPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  renameSync(tempPath, filePath)
}

export function updateSettings(
  userDataDir: string,
  patch: SettingsPatch & {
    lastProjectPath?: string | null
    recentProjects?: string[]
    projectsOpenedAt?: Record<string, number>
    newProjectsFolder?: string
    windowBounds?: WindowBounds | null
    mcpServers?: SavedMcpServer[]
  }
): CarbonideSettings {
  const current = readSettings(userDataDir)
  const { permissionMode, delegateApproval, hiddenSkills } = patch
  const next: CarbonideSettings = {
    theme: { ...current.theme, ...patch.theme },
    composer: { ...current.composer, ...patch.composer },
    lastProjectPath:
      patch.lastProjectPath === undefined ? current.lastProjectPath : patch.lastProjectPath,
    recentProjects: patch.recentProjects ?? current.recentProjects,
    projectsOpenedAt: patch.projectsOpenedAt ?? current.projectsOpenedAt,
    newProjectsFolder: patch.newProjectsFolder ?? current.newProjectsFolder,
    windowBounds: patch.windowBounds === undefined ? current.windowBounds : patch.windowBounds,
    chat: patch.chat ?? current.chat,
    chatView: { ...current.chatView, ...patch.chatView },
    permissionModes: permissionMode
      ? {
          ...current.permissionModes,
          [permissionMode.root]: { mode: permissionMode.mode, folder: permissionMode.folder }
        }
      : current.permissionModes,
    delegateApprovals: delegateApproval
      ? Object.fromEntries([
          ...Object.entries(current.delegateApprovals).filter(([root]) => root !== delegateApproval.root),
          ...(delegateApproval.folder ? [[delegateApproval.root, delegateApproval.folder] as const] : [])
        ])
      : current.delegateApprovals,
    panels: patch.panels ? { ...current.panels, [patch.panels.root]: patch.panels.layout } : current.panels,
    mcpServers: patch.mcpServers ?? current.mcpServers,
    hiddenSkills: hiddenSkills
      ? { ...current.hiddenSkills, [hiddenSkills.root]: hiddenSkills.names }
      : current.hiddenSkills
  }
  writeSettings(userDataDir, next)
  return next
}

export function rememberOpenedProject(userDataDir: string, path: string): CarbonideSettings {
  const current = readSettings(userDataDir)
  const recentProjects = rememberRecentProject(current.recentProjects, path)
  return updateSettings(userDataDir, {
    lastProjectPath: path,
    recentProjects,
    projectsOpenedAt: timesOf(recentProjects, { ...current.projectsOpenedAt, [path]: Date.now() })
  })
}

/** Lists a project that was made but not opened. The last project stays the same. */
export function rememberUnopenedProject(userDataDir: string, path: string): void {
  const current = readSettings(userDataDir)
  const recentProjects = rememberRecentProject(current.recentProjects, path)
  updateSettings(userDataDir, { recentProjects, projectsOpenedAt: timesOf(recentProjects, current.projectsOpenedAt) })
}

function timesOf(paths: string[], times: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(times).filter(([path]) => paths.includes(path)))
}

/** Takes a project off the list of recent ones. */
export function forgetRecentProject(userDataDir: string, path: string): void {
  const current = readSettings(userDataDir)
  const recentProjects = current.recentProjects.filter((entry) => entry !== path)
  updateSettings(userDataDir, {
    recentProjects,
    projectsOpenedAt: timesOf(recentProjects, current.projectsOpenedAt),
    ...(current.lastProjectPath === path ? { lastProjectPath: null } : {})
  })
}

/** Clears the saved project only if it is still `path`. Nothing can be saved between the check and the write. */
export function forgetLastProject(userDataDir: string, path: string): void {
  if (readSettings(userDataDir).lastProjectPath === path) {
    updateSettings(userDataDir, { lastProjectPath: null })
  }
}
