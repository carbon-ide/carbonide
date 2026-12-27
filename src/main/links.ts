import { lstat, readlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

/** As many links as Linux follows for one path. */
const MAX_LINKS = 40

export function isInside(folder: string, path: string): boolean {
  const from = relative(folder, path)
  return from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from)
}

/** Opening a path on another computer sends the user's Windows login there, and the path can come from an agent. */
function isNetworkPath(path: string): boolean {
  return /^[\\/]{2}/.test(path)
}

/**
 * The link targets that are followed on Windows wherever they lead: a full path on a drive, or a relative path. One that
 * starts with a separator can be an NT path such as `\Device\Mup`, which leads to another computer, and `readlink` does
 * not say so. Of those, only a share path inside an open folder is followed.
 */
const WINDOWS_TARGET = /^(?:[a-z]:[\\/]|(?![\\/]|[a-z]:))/i
/** Windows can store this before a full path on a drive. With `..`, the path could leave the drive again. */
const DRIVE_PREFIX = /^\\\?\?\\(?=[a-z]:[\\/])(?!.*[\\/]\.\.(?:[\\/]|$))/is

/** A server, a share and the rest, but not the `\\?\` or `\\.\` form. */
const SHARE_PATH = /^[\\/]{2}(?![?.]+[\\/])[^\\/]+[\\/](?!\.{1,2}(?:[\\/]|$))[^\\/]+(.*)$/s

/**
 * Whether this is a normal network path whose `..` never climb above its share. Node stops them at the share when it
 * normalizes a path, so one that leaves the share would look like it stays inside.
 */
function isSharePath(path: string): boolean {
  const rest = SHARE_PATH.exec(path)?.[1]
  if (rest === undefined) {
    return false
  }
  let depth = 0
  for (const name of rest.split(/[\\/]/)) {
    if (name === '..') {
      depth -= 1
    } else if (name && name !== '.') {
      depth += 1
    }
    if (depth < 0) {
      return false
    }
  }
  return true
}

/** The first link on the way from `folder` to `path`, and where the whole path leads through it. */
async function firstLink(folder: string, path: string): Promise<{ target: string; path: string } | null> {
  const names = relative(folder, path).split(sep).filter(Boolean)
  let at = folder
  for (const [index, name] of names.entries()) {
    at = join(at, name)
    const stats = await lstat(at).catch(() => null)
    if (!stats) {
      return null
    }
    if (stats.isSymbolicLink()) {
      const stored = await readlink(at)
      // Elsewhere a backslash is part of a name.
      const target = process.platform === 'win32' ? stored.replace(DRIVE_PREFIX, '') : stored
      return { target, path: resolve(dirname(at), target, ...names.slice(index + 1)) }
    }
  }
  return null
}

/**
 * Whether a path leads to another computer. Ask this before `stat`, `open` or `realpath` gets the path. It follows the
 * links by hand, because opening the path or asking for its real path would already reach the other computer. The user
 * opened the folders in `bases`, so those may be on one.
 */
export async function reachesNetwork(path: string, bases: string[]): Promise<boolean> {
  const baseOf = (candidate: string): string | undefined => bases.find((base) => isInside(base, candidate))
  const refused = (candidate: string): boolean => isNetworkPath(candidate) && !baseOf(candidate)
  const refusedTarget = (target: string): boolean =>
    process.platform === 'win32'
      ? !WINDOWS_TARGET.test(target) && !(isSharePath(target) && baseOf(target))
      : refused(target)
  let current = path
  // The last round only looks at where the last allowed link led. One more link is refused.
  for (let links = 0; links <= MAX_LINKS; links += 1) {
    if (refused(current)) {
      return true
    }
    let link: Awaited<ReturnType<typeof firstLink>>
    try {
      link = await firstLink(baseOf(current) ?? parse(current).root, current)
    } catch {
      // Nobody can tell where a link leads that cannot be read.
      return true
    }
    if (!link) {
      return false
    }
    if (refusedTarget(link.target)) {
      return true
    }
    current = link.path
  }
  return true
}
