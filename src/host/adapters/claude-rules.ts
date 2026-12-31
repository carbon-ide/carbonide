import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { readBoundedFile } from './instructions'

export type RestrictingRules = { deny?: string[]; ask?: string[] }

export type ProjectRestrictions = {
  rules: RestrictingRules
  /** Settings files that exist but could not be used in full, so rules in them can be missing from `rules`. */
  unusable: string[]
}

const RULE_KINDS = ['deny', 'ask'] as const
const LOCAL_SETTINGS = '.claude/settings.local.json'
const SETTINGS_FILES = ['.claude/settings.json', LOCAL_SETTINGS] as const
/** A file rule whose path starts at the folder of the settings that define it. Two slashes mean the filesystem root. */
const ANCHORED_RULE = /^(Read|Edit|Write|NotebookEdit|Glob|Grep)\(\/(?!\/)/
/** A file rule that takes paths out of the rules listed before it, such as `Read(!sample.env)` or `Read(./!sample.env)`. */
const EXCEPTION_RULE = /^(Read|Edit|Write|NotebookEdit|Glob|Grep)\(\s*(?:\.\/)?!/

/** The folder as an absolute rule path: `/home/me/app` becomes `//home/me/app`, and `C:\app` becomes `//c/app`. */
export function rulePath(cwd: string, platform: NodeJS.Platform = process.platform): string {
  const posix =
    platform === 'win32'
      ? cwd.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`).replace(/\\/g, '/')
      : cwd
  return `/${posix.replace(/[\\*?[\]]/g, '\\$&')}`
}

/** The nearest folder at or above `cwd` that holds a `.git` entry, or null outside a repository. */
export function checkoutRoot(cwd: string): string | null {
  for (let folder = cwd; ; folder = dirname(folder)) {
    if (existsSync(join(folder, '.git'))) {
      return folder
    }
    if (dirname(folder) === folder) {
      return null
    }
  }
}

/** The root of the main checkout when `root` is a linked git worktree, and `root` itself otherwise. */
export function mainCheckoutRoot(root: string): string {
  try {
    // A command in the run can replace these files, so they are read without waiting on a pipe or a device.
    const gitDir = /^gitdir: (.+)/.exec(readBoundedFile(root, join(root, '.git'))?.text ?? '')?.[1]?.trim()
    if (!gitDir) {
      // `.git` is a folder in the main checkout.
      return root
    }
    const worktreeDir = resolve(root, gitDir)
    const commonPath = readBoundedFile(worktreeDir, join(worktreeDir, 'commondir'))?.text.trim()
    if (!commonPath) {
      // A submodule has no `commondir`.
      return root
    }
    const commonDir = resolve(worktreeDir, commonPath)
    // A bare repository has no main checkout.
    return basename(commonDir) === '.git' ? realpathSync(dirname(commonDir)) : root
  } catch {
    // The main checkout no longer exists.
    return root
  }
}

/** Whether Claude keeps the local settings file at this root of the main checkout, instead of next to the shared file. */
function holdsLocalSettings(root: string): boolean {
  if (root === realHome()) {
    return false
  }
  const user = process.getuid?.()
  return [root, join(root, '.git'), join(root, '.claude')].every((path) => {
    const owner = lstatSync(path, { throwIfNoEntry: false })?.uid
    return user === undefined || owner === undefined || owner === user
  })
}

function realHome(): string | null {
  try {
    return realpathSync(homedir())
  } catch {
    return null
  }
}

/**
 * The project's settings files, each with the folder its links may not leave. Claude usually keeps the local file at the
 * root of the main checkout, and still reads one next to the shared file.
 */
function settingsFiles(folder: string, platform: NodeJS.Platform): Array<{ root: string; path: string }> {
  const root = checkoutRoot(folder)
  const files = SETTINGS_FILES.map((file) => ({ root: root ?? folder, path: join(folder, file) }))
  // Claude does not use the main checkout on Windows. The lookup is skipped there, because a `.git` file can point to a
  // network share, and opening that would block the host.
  if (root && platform !== 'win32') {
    const main = mainCheckoutRoot(root)
    if (main !== folder && holdsLocalSettings(main)) {
      files.push({ root: main, path: join(main, LOCAL_SETTINGS) })
    }
  }
  return files
}

function isMissing(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isFile() && stat.size === 0
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

/** The file's permission settings, or null when the file exists but cannot be used. A link may not leave `root`. */
function readPermissions(root: string, path: string): Record<string, unknown> | null {
  if (isMissing(path)) {
    return {}
  }
  try {
    // Windows PowerShell saves UTF-8 with a byte order mark, which Claude accepts and JSON.parse does not.
    const settings: unknown = JSON.parse(readBoundedFile(root, path)?.text.replace(/^\uFEFF/, '') ?? 'null')
    if (!isRecord(settings)) {
      return null
    }
    const { permissions = {} } = settings
    return isRecord(permissions) ? permissions : null
  } catch {
    return null
  }
}

/**
 * The project's `deny` and `ask` rules. They can only restrict Claude, so they apply before the project is trusted.
 * Nothing else in these files is returned, because the rest can grant access or run commands.
 */
export function projectRestrictions(
  cwd: string,
  platform: NodeJS.Platform = process.platform
): ProjectRestrictions {
  const folder = realpathSync(cwd)
  const unusable: string[] = []
  const sources = settingsFiles(folder, platform).map(({ root, path }) => {
    const permissions = readPermissions(root, path)
    // When only a list or an entry has the wrong type, the file is reported and its other rules still apply.
    if (!permissions || RULE_KINDS.some((kind) => kind in permissions && !isStringList(permissions[kind]))) {
      unusable.push(path)
    }
    return permissions ?? {}
  })
  const rules: RestrictingRules = {}
  for (const kind of RULE_KINDS) {
    const listed = sources
      .map((source) => (Array.isArray(source[kind]) ? (source[kind] as unknown[]) : []))
      .map((list) => list.filter((rule): rule is string => typeof rule === 'string'))
      .filter((list) => list.length > 0)
      // Claude lets an exception reach only its own file's rules, but here all files are passed on as one source. Only
      // the first list can keep its exceptions. Dropping the others can only restrict more.
      .flatMap((list, index) => (index === 0 ? list : list.filter((rule) => !EXCEPTION_RULE.test(rule))))
      // These rules are passed on from outside the project's settings, where a single slash has another anchor.
      .map((rule) => rule.replace(ANCHORED_RULE, (_, tool: string) => `${tool}(${rulePath(folder)}/`))
    if (listed.length > 0) {
      rules[kind] = listed
    }
  }
  return { rules, unusable }
}
