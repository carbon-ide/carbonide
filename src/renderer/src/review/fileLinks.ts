export type FilePlace = { path: string; line: number | null }

export type TextPart = string | ({ label: string } & FilePlace)

const CODE_FILE =
  /\.(?:[cm]?[jt]sx?|json|mdx?|markdown|s?css|less|html?|ya?ml|toml|csv|txt|py|rb|go|rs|java|kt|swift|sql|prisma|graphql|sh|svg|png|pdf|zip|lock)$/i

/** A block of code, also one that is still being written or that starts right after a list marker. Group 1 is its fence. */
const CODE_BLOCK =
  /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t][ \t>]*)*(`{3,}(?=[^`\n]*$)|~{3,})[^\n]*(?:\n[\s\S]*?(?:^[ \t>]*\1[`~]*[ \t]*$|(?![\s\S]))|(?![\s\S]))/

/** Code in a line. Group 3 is the code. */
const INLINE_CODE = /(?<!`)(`+)(?!`)([^\n]*?[^`\n])\2(?!`)/

/**
 * A Markdown link. Group 4 is the label, and group 5 or 6 the target. Next.js has folders such as `[[...slug]]` and
 * `(marketing)`, so both can have brackets of their own.
 */
const LINK =
  /\[((?:[^[\]\n]|\[(?:[^[\]\n]|\[[^[\]\n]*\])*\])+)\]\((?:<([^<>\n]+)>|((?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))+))\)/

/** Code comes first, so nothing in it is read as a link. */
const CANDIDATE = new RegExp([CODE_BLOCK, INLINE_CODE, LINK].map(({ source }) => source).join('|'), 'gm')

/** The folders of Next.js that have parentheses: `(group)`, and `(.)`, `(..)` and `(...)` before a name. */
const ROUTE_GROUP = /(^|\/)(?:\((?:\.{1,3}|[\w-]+)\))+/g

/** `//host/share`, also with backslashes. Windows sends the login of the user to that host. */
const NETWORK_PATH = /^[\\/]{2}/

/** The target of a link is a file when it has a folder, a known ending, a line, or the same text as the label. */
function namesFile(path: string, hasLine: boolean, label: string): boolean {
  return hasLine || /[\\/]/.test(path) || /^\.\w/.test(path) || CODE_FILE.test(path) || path === label
}

/**
 * Reads `path`, `path:12`, `path:12:3` and `path#L12`. Null for a web address and for a text that names no file. Only a
 * link has a label.
 */
function placeOf(target: string, label?: string): FilePlace | null {
  const [, named = '', line, hashLine] = /^(.*?)(?::(\d+)(?:[:-]\d+)?|#L(\d+)(?:-L?\d+)?)?$/.exec(target) ?? []
  let path = named.replace(/^file:\/\//, '')
  if (!path || /^[a-z][a-z0-9+.-]+:/i.test(path) || path.startsWith('#')) {
    return null
  }
  const at = line ?? hashLine
  if (label !== undefined) {
    try {
      // The line is gone by now, so an escaped `#` is part of the name.
      path = decodeURIComponent(path)
    } catch {
      // A name with a percent sign of its own.
    }
    if (!namesFile(path, at !== undefined, label)) {
      return null
    }
  } else if (!CODE_FILE.test(path) || /[\s*{}()<>|]/.test(path.replace(ROUTE_GROUP, '$1'))) {
    // A text in backticks is mostly code, so only a clear file name counts.
    return null
  }
  return NETWORK_PATH.test(path) ? null : { path, line: Number(at) || null }
}

/** Finds the files that a message of the agent names. Everything else stays as it was written. */
export function fileLinks(text: string): TextPart[] {
  const parts: TextPart[] = []
  let end = 0
  for (const match of text.matchAll(CANDIDATE)) {
    const [whole, , , code, label, bracketed, plain] = match
    const place = placeOf(bracketed ?? plain ?? code ?? '', label)
    if (place) {
      parts.push(text.slice(end, match.index), { label: label ?? code ?? place.path, ...place })
      end = match.index + whole.length
    }
  }
  return [...parts, text.slice(end)].filter((part) => part !== '')
}

/**
 * The place that one file link of a message names, when it has a line and is in one of the `bases`. Null for every other
 * link. A relative path belongs to the first folder, so it is in the project unless it goes up.
 */
export function lineInProject(link: string, bases: string[]): { path: string; line: number } | null {
  // A path without any marks around it is a link too.
  const place = [link, `\`${link}\``].flatMap(fileLinks).find((part) => typeof part !== 'string')
  if (!place || place.line === null) {
    return null
  }
  const { path, line } = place
  const comparable = (name: string): string => {
    const slashed = name.replace(/\\/g, '/').replace(/\/+$/, '')
    // Only Windows takes two names that differ in case for the same file.
    return /^[a-z]:/i.test(slashed) ? slashed.toLowerCase() : slashed
  }
  const named = comparable(path)
  const isAbsolute = /^(?:\/|~|[a-z]:)/.test(named)
  const isInside = !isAbsolute || bases.some((base) => named.startsWith(`${comparable(base)}/`))
  return isInside && !named.split('/').includes('..') ? { path, line } : null
}
