/** Where the briefs are in a project. The agents' script and the window use this too, so it must not touch the disk. */
export const CARBON_DIR = '.carbon'
export const BRIEFS_DIR = '.carbon/briefs'

export type BriefTarget = { kind: 'file'; path: string } | { kind: 'group'; id: string }

/** The brief file below the project root. */
export function briefFileOf(target: BriefTarget): string {
  return `${BRIEFS_DIR}/${briefPath(target)}`
}

/** Path below `.carbon/briefs`, or null when the name could lead out of that folder. */
export function briefPath(target: BriefTarget): string | null {
  if (target.kind === 'file') {
    return isSafePath(target.path) ? `files/${target.path}.json` : null
  }
  return target.id.length > 0
    ? `groups/${target.id.split(':').map(encodeSegment).join('/')}.json`
    : null
}

/** The reverse of `briefPath`. Null when no source file or group uses this path. */
export function briefTarget(path: string): BriefTarget | null {
  const match = /^(files|groups)\/(.+)\.json$/s.exec(path)
  const name = match?.[2]
  if (!match || !name) {
    return null
  }
  const target: BriefTarget =
    match[1] === 'files'
      ? { kind: 'file', path: name }
      : { kind: 'group', id: name.split('/').map(decodeSegment).join(':') }
  return briefPath(target) === path ? target : null
}

function isSafePath(path: string): boolean {
  return (
    !/[\\\0]|^[a-z]:/i.test(path) &&
    path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  )
}

/** Group ids hold characters that some systems do not allow in a file name, such as `:` and `*`. */
function encodeSegment(segment: string): string {
  if (segment === '') {
    return '%'
  }
  return segment.replace(
    /[%<>:"/\\|?*\u0000-\u001f]|^\.+$|[. ]$/g,
    (found) => [...found].map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`).join('')
  )
}

function decodeSegment(segment: string): string {
  return segment === '%'
    ? ''
    : segment.replace(/%([0-9a-f]{2})/g, (_found, code: string) => String.fromCharCode(parseInt(code, 16)))
}
