import type { ProjectOpenResult } from './ipc'

/** A project that was opened before. */
export type RecentProject = {
  path: string
  /** In milliseconds. Null when it was opened before Carbonide kept the time. */
  openedAt: number | null
  /** Its folder is gone. */
  missing: boolean
}

/** The folder that new project folders go into. The label is shorter, with `~` for the home folder. */
export type NewProjectsFolder = { path: string; label: string }

export type FolderPlan = { ok: true; path: string } | { ok: false; error: string }

export type CloneProgress = {
  /** What Git does now, such as `Receiving objects`. */
  step: string
  /** Null while Git does not say how much there is. */
  percent: number | null
  /** The clone is complete and its project opens now, so there is nothing left to cancel. */
  cloned?: true
}

/** What the start screen can do. Only one new folder is made at a time. */
export type StartApi = {
  recents: () => Promise<RecentProject[]>
  /** Takes a project off the list. Its folder stays as it is. */
  forget: (path: string) => Promise<RecentProject[]>
  folder: () => Promise<NewProjectsFolder>
  /** Lets the user choose where new folders go. Resolves with the earlier place when the user cancels. */
  pickFolder: () => Promise<NewProjectsFolder>
  /** The exact folder that a project of this name would get. Nothing is created. */
  plan: (name: string) => Promise<FolderPlan>
  /** Creates a planned folder with Git and opens it. */
  create: (path: string) => Promise<ProjectOpenResult>
  /** Clones into a planned folder and opens it. */
  clone: (address: string, path: string) => Promise<ProjectOpenResult>
  /** Stops the clone. Resolves when everything that it created is gone. */
  cancelClone: () => Promise<void>
  onCloneProgress: (listener: (progress: CloneProgress) => void) => () => void
  /** Opens a copy of the sample project. */
  sample: () => Promise<ProjectOpenResult>
  /** Opens a folder that the user dropped on the window. */
  openDropped: (file: File) => Promise<ProjectOpenResult>
}

const MAX_NAME = 100
/** Windows keeps these names for devices, also with an extension. */
const DEVICE_NAME = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i

/** Whether a project folder can have this name on every system. */
export function isFolderName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length <= MAX_NAME &&
    /^[\w.][\w.-]*$/.test(name) &&
    !name.endsWith('.') &&
    name.toLowerCase() !== '.git' &&
    !DEVICE_NAME.test(name)
  )
}

const LEADING_WORDS = new Set(
  'a an and app build can could create i like make me my new please project the to want would you'.split(' ')
)
const MAX_WORDS = 4
const MAX_WORD = 24
const FALLBACK_NAME = 'new-project'

/** A folder name from what the user wants to build. */
export function projectFolderName(description: string): string {
  const words =
    description
      .normalize('NFKD')
      .replace(/[\p{M}'’]/gu, '')
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? []
  const start = words.findIndex((word) => !LEADING_WORDS.has(word))
  const name = (start < 0 ? words : words.slice(start))
    .slice(0, MAX_WORDS)
    .map((word) => word.slice(0, MAX_WORD))
    .join('-')
  return isFolderName(name) ? name : FALLBACK_NAME
}

export type RepositoryAddress = { ok: true; address: string; name: string } | { ok: false; error: string }

const ONLY_HTTPS_AND_SSH = 'Use an address that starts with https:// or ssh://, or one like git@github.com:owner/name.git.'
const NO_SECRETS =
  'Leave the name, password or token out of the address. Git uses the sign-in that is already on this computer.'
const NOT_AN_ADDRESS = 'This is not the address of a repository.'

/** The short form of an ssh address, which has no protocol. */
const SHORT_SSH = /^\w[\w.-]*@[a-z0-9][a-z0-9.-]*:(?!\/\/)([\w~/][\w.~+/-]*)$/i
const HOST = /^(?:[a-z0-9][a-z0-9.-]*|\[[0-9a-f:.]+\])$/i

/**
 * Checks what the user pasted. Git also takes local paths and helpers that run commands, so only https and ssh pass,
 * and nothing that Git or ssh could read as an option.
 */
export function readRepositoryAddress(text: string): RepositoryAddress {
  const refuse = (error: string): RepositoryAddress => ({ ok: false, error })
  const pasted = text.trim()
  if (!pasted) {
    return refuse('Paste the address of a repository.')
  }
  if (/[\s\p{Cc}\\]/u.test(pasted) || pasted.startsWith('-')) {
    return refuse(NOT_AN_ADDRESS)
  }
  const named = (address: string, path: string): RepositoryAddress => {
    const name = path.replace(/\/+$/, '').split('/').at(-1)?.replace(/\.git$/i, '')
    return isFolderName(name) ? { ok: true, address, name } : refuse(NOT_AN_ADDRESS)
  }
  const short = SHORT_SSH.exec(pasted)
  if (short) {
    return named(pasted, short[1] ?? '')
  }
  // The URL parser would repair an address such as `https:github.com`.
  if (!/^(https|ssh):\/\//i.test(pasted)) {
    return refuse(ONLY_HTTPS_AND_SSH)
  }
  let url: URL
  try {
    url = new URL(pasted)
  } catch {
    return refuse(NOT_AN_ADDRESS)
  }
  const ssh = url.protocol === 'ssh:'
  if (url.password || (url.username && !ssh)) {
    return refuse(NO_SECRETS)
  }
  if (
    !HOST.test(url.hostname) ||
    (url.username && !/^\w[\w.-]*$/.test(url.username)) ||
    url.search ||
    url.hash ||
    // Git decodes these, so a line break or an option could hide in them.
    url.pathname.includes('%')
  ) {
    return refuse(NOT_AN_ADDRESS)
  }
  return named(url.href, url.pathname)
}
