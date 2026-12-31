import { createHash, type Hash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import type { AdapterProvider } from '../shared/adapters'
import { checkoutRoot, mainCheckoutRoot } from './adapters/claude-rules'
import { readOpenedFile } from './contained-file'

export const PROJECT_SKILL_DIRS = ['.carbon/skills', '.claude/skills', '.agents/skills', '.cursor/skills', '.codex/skills']
export const USER_SKILL_DIRS = ['.claude/skills', '.agents/skills', '.cursor/skills', '.codex/skills']
const CODEX_CONFIG = '.codex/config.toml'
/** Every session is told where these skills are. */
const TOLD_SKILL_DIRS = ['.carbon/skills/initialize', '.carbon/skills/update']
/**
 * The skill folders that each agent reads by itself when it starts. Chat never loads the project settings of Claude and
 * Cursor, and Cursor does not get the user's either.
 */
const LOADED_SKILL_DIRS: Record<AdapterProvider, { project: string[]; user: string[] }> = {
  claude: { project: [], user: ['.claude/skills'] },
  codex: { project: ['.agents/skills', '.codex/skills'], user: ['.agents/skills', '.codex/skills'] },
  cursor: { project: [], user: [] },
  fake: { project: [], user: [] }
}
/** A skill folder can hold scripts and examples. More than this many files are not worth the wait. */
const MAX_ENTRIES = 2000
const MAX_DEPTH = 4
/** Vendors keep their history in some of these files, so they can grow to many megabytes. */
const MAX_FILE_BYTES = 32 * 1024 * 1024

/** With `byContent`, the times of the files do not count, because a copy that is made again has new ones. */
function hashFolder(hash: Hash, dir: string, budget: { left: number }, byContent: boolean, depth = 0): void {
  let entries: string[]
  try {
    entries = readdirSync(dir).sort()
  } catch {
    return
  }
  for (const name of entries) {
    if (budget.left <= 0) {
      return
    }
    budget.left -= 1
    const path = join(dir, name)
    try {
      // This follows a link, because a skill is often a link to a shared folder.
      const stat = statSync(path)
      if (!stat.isDirectory()) {
        hash.update(`${path}\0${stat.size}\0${byContent ? readText(path) : stat.mtimeMs}\n`)
      } else if (depth < MAX_DEPTH) {
        hash.update(`${path}\n`)
        hashFolder(hash, path, budget, byContent, depth + 1)
      }
    } catch {
      // A file that is gone by now shows up as a change the next time.
    }
  }
}

/**
 * Follows links, because many users keep their settings in a linked folder. A project can link one of these names to a
 * pipe or a device, which would never end.
 */
function readText(path: string): string {
  let fd: number | undefined
  try {
    // Without O_NONBLOCK, opening a named pipe would wait for a writer.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    const stat = fstatSync(fd)
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? readOpenedFile(fd, stat.size).toString('utf8') : ''
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
  }
}

/** Named fields only. Vendors also keep counters in these files, which change with every turn. */
function jsonFields(path: string, fields: string[]): string {
  try {
    const parsed = JSON.parse(readText(path)) as Record<string, unknown> | null
    return JSON.stringify(fields.map((field) => parsed?.[field] ?? null))
  } catch {
    return ''
  }
}

/** These fields of a Codex config, in any form that TOML allows. */
function codexFields(toml: string, fields: string[]): string {
  try {
    const parsed = parse(toml, { integersAsBigInt: 'asNeeded' })
    return JSON.stringify(
      fields.map((field) => parsed[field] ?? null),
      // JSON has no form for a large integer.
      (_key, value: unknown) => (typeof value === 'bigint' ? String(value) : value)
    )
  } catch {
    // Codex cannot read this file either.
    return ''
  }
}

function hashFolders(root: string, dirs: string[], byContent = false): string {
  const hash = createHash('sha256')
  const budget = { left: MAX_ENTRIES }
  for (const dir of dirs) {
    hashFolder(hash, join(root, dir), budget, byContent)
  }
  return hash.digest('hex')
}

/** The MCP servers that only Codex loads from a project, and only from one that it trusts. */
function projectServers(root: string): string {
  return codexFields(readText(join(root, CODEX_CONFIG)), ['mcp_servers'])
}

/** What a project offers to the agents. Each part changes when its files change. */
export type ProjectSetup = { skills: string; servers: string }

/** The message can point any agent to any of these skills, so they count for all agents. */
export function projectSetup(root: string): ProjectSetup {
  return { skills: hashFolders(root, PROJECT_SKILL_DIRS), servers: projectServers(root) }
}

/**
 * The main checkout that holds the project when the run in `checkout` is a git worktree of it, or null. A plain copy has
 * no trust of its own, and a project that is itself a worktree has that of another folder. No `.git` file is followed.
 */
function projectCheckout(checkout: string, project: string): string | null {
  const root = checkoutRoot(realpathSync(project))
  const isWorktree = lstatSync(join(checkout, '.git')).isFile()
  return root && isWorktree && lstatSync(join(root, '.git')).isDirectory() ? root : null
}

/** What the Codex config says about the trust of this folder. On Windows, the case of a path does not matter. */
function trustLevel(projects: Record<string, { trust_level?: unknown } | undefined>, path: string): unknown {
  const keyOf = (key: string): string => (process.platform === 'win32' ? key.toLowerCase() : key)
  return Object.entries(projects).find(([key]) => keyOf(key) === keyOf(path))?.[1]?.trust_level
}

/** Whether an agent that works in `cwd`, a run of `project`, loads the MCP servers of the project. */
export function loadsProjectServers(
  provider: AdapterProvider,
  cwd: string,
  home: string = homedir(),
  project: string = cwd
): boolean {
  if (provider !== 'codex') {
    return false
  }
  try {
    const { projects } = parse(readText(join(home, CODEX_CONFIG)), { integersAsBigInt: 'asNeeded' })
    const trust = (projects ?? {}) as Record<string, { trust_level?: unknown } | undefined>
    const folder = realpathSync(cwd)
    const checkout = checkoutRoot(folder)
    // A git worktree has the trust of its main checkout. A `.git` file is not followed on Windows, because it can name a
    // network share.
    const main = checkout && process.platform !== 'win32' ? mainCheckoutRoot(checkout) : null
    const own = checkout && projectCheckout(checkout, project)
    const levels = [folder, checkout, main, own].flatMap((path) => (path && trustLevel(trust, path)) || [])
    return levels[0] === 'trusted'
  } catch {
    return false
  }
}

/**
 * Changes when the skills, plugins, or MCP servers change that the agent loads when it starts in `cwd`. It reads no
 * login.
 */
export function agentSetup(
  provider: AdapterProvider,
  cwd: string,
  home: string = homedir(),
  projectRoot: string = cwd
): string {
  const { project, user } = LOADED_SKILL_DIRS[provider]
  const parts = [hashFolders(cwd, [...TOLD_SKILL_DIRS, ...project], true), hashFolders(home, user)]
  if (provider === 'claude') {
    parts.push(
      readText(join(home, '.claude/plugins/installed_plugins.json')),
      jsonFields(join(home, '.claude.json'), ['mcpServers']),
      jsonFields(join(home, '.claude/settings.json'), ['enabledPlugins'])
    )
  } else if (provider === 'codex') {
    parts.push(
      codexFields(readText(join(home, CODEX_CONFIG)), ['mcp_servers', 'plugins', 'skills', 'marketplaces']),
      loadsProjectServers(provider, cwd, home, projectRoot) ? projectServers(cwd) : codexFields('', ['mcp_servers'])
    )
  }
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}
