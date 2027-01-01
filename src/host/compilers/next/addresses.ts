import type { TextPart } from '../../graph/values'
import type { Structural } from './routes'

/** Where an address leads. `unreadable` is an address that can lead to several pages, or that is not known enough. */
export type Destination =
  | { to: 'page'; id: string; hasQuery: boolean }
  /** Only the query changes, on the page that is open. */
  | { to: 'same-page' }
  | { to: 'no-page'; address: string }
  /** Another website, a file, an API route or a part of the same page. */
  | { to: 'elsewhere' }
  | { to: 'unreadable' }

type Segment = TextPart[]

type Target = { id: string; isPage: boolean; segments: string[] }

const ELSEWHERE: Destination = { to: 'elsewhere' }
const UNREADABLE: Destination = { to: 'unreadable' }

/**
 * Gives the page that an address opens, in the way Next.js does it. `basePath` is not part of the addresses that `Link`,
 * the router and the redirects get, but a plain `a` has to name it.
 */
export function createMatcher(
  structural: readonly Structural[],
  files: readonly string[],
  basePath: string
): (parts: readonly TextPart[], isPlain: boolean) => Destination {
  const targets = structural.flatMap(({ kind, id, label }): Target[] => {
    const segments = label.split('/').filter(Boolean)
    // A page that opens over another one, such as `(.)photo`, has no address of its own.
    const hasAddress = (kind === 'route' || kind === 'endpoint') && !segments.some((name) => name.startsWith('(.'))
    return hasAddress ? [{ id, isPage: kind === 'route', segments }] : []
  })
  const publicFiles = new Set(
    files.flatMap((file) => (file.startsWith('public/') ? [file.slice('public'.length)] : []))
  )
  const base = basePath.split('/').filter(Boolean)

  return (parts, isPlain) => {
    const [first] = parts
    if (first === undefined || first === '') {
      return parts.length > 1 ? UNREADABLE : ELSEWHERE
    }
    if (first === null) {
      return UNREADABLE
    }
    if (first.startsWith('?')) {
      return { to: 'same-page' }
    }
    if (/^([a-z][a-z\d+.-]*:|[/\\]{2}|#)/i.test(first)) {
      return ELSEWHERE
    }
    // What `edit` or `../edit` opens depends on the address that is open.
    if (!first.startsWith('/')) {
      return UNREADABLE
    }
    const { path, hasQuery } = splitQuery(parts)
    let segments = segmentsOf(path)
    if (segments.some(isStep)) {
      return UNREADABLE
    }
    const address = `/${segments.map((segment) => segment.map((part) => part ?? '*').join('')).join('/')}`
    if (isPlain && base.length > 0) {
      const start = segments.slice(0, base.length)
      if (start.some((segment) => segment.includes(null))) {
        return UNREADABLE
      }
      if (start.length < base.length || start.some(([name], index) => name !== base[index])) {
        return isFile(segments) ? ELSEWHERE : { to: 'no-page', address }
      }
      segments = segments.slice(base.length)
    }
    // Two unknown parts next to each other, such as `${id}${rest}`, do not show where a segment ends.
    if (segments.some((segment) => segment.some((part, index) => part === null && segment[index + 1] === null))) {
      return UNREADABLE
    }
    if (segments.every((segment) => !segment.includes(null)) && publicFiles.has(`/${segments.flat().join('/')}`)) {
      return ELSEWHERE
    }
    const found = best(targets.filter((target) => fits(segments, target.segments, false)))
    // `item-${id}` can also be a fixed page such as `item-new`.
    if (found !== best(targets.filter((target) => fits(segments, target.segments, true)))) {
      return UNREADABLE
    }
    if (found) {
      return found.isPage ? { to: 'page', id: found.id, hasQuery } : ELSEWHERE
    }
    if (isFile(segments) || segments[0]?.[0] === '_next') {
      return ELSEWHERE
    }
    return targets.some((target) => canFit(segments, target.segments)) ? UNREADABLE : { to: 'no-page', address }
  }
}

/** Gives the id of the API route that an address of `fetch` leads to. Null for a page, and when the code does not show it. */
export function createRouteMatcher(
  structural: readonly Structural[],
  basePath: string
): (parts: readonly TextPart[]) => string | null {
  const targets = structural.flatMap(({ kind, id, label }): Target[] =>
    kind === 'route' || kind === 'endpoint' ? [{ id, isPage: kind === 'route', segments: label.split('/').filter(Boolean) }] : []
  )
  const base = basePath.split('/').filter(Boolean)
  return (parts) => {
    const [first] = parts
    if (typeof first !== 'string' || !/^\/(?!\/)/.test(first)) {
      return null
    }
    const segments = segmentsOf(splitQuery(parts).path)
    if (segments.some(isStep)) {
      return null
    }
    if (base.some((name, index) => segments[index]?.length !== 1 || segments[index][0] !== name)) {
      return null
    }
    const own = segments.slice(base.length)
    const found = best(targets.filter((target) => fits(own, target.segments, false)))
    // `/api/bikes/export${query}` can be the fixed route `export`, and not only `[id]`.
    if (found !== best(targets.filter((target) => fits(own, target.segments, true)))) {
      return null
    }
    return found && !found.isPage ? found.id : null
  }
}

/** The path of an address, without what comes after `?` or `#`. */
function splitQuery(parts: readonly TextPart[]): { path: TextPart[]; hasQuery: boolean } {
  const path: TextPart[] = []
  for (const part of parts) {
    const end = part === null ? -1 : part.search(/[?#]/)
    if (part !== null && end >= 0) {
      return { path: [...path, part.slice(0, end)], hasQuery: part[end] === '?' }
    }
    path.push(part)
  }
  return { path, hasQuery: false }
}

function segmentsOf(path: readonly TextPart[]): Segment[] {
  const segments: Segment[] = [[]]
  for (const part of path) {
    if (part === null) {
      segments.at(-1)?.push(null)
      continue
    }
    part.split('/').forEach((text, index) => {
      if (index > 0) {
        segments.push([])
      }
      const segment = segments.at(-1)
      if (segment && text !== '') {
        const last = segment.at(-1)
        if (typeof last === 'string') {
          segment[segment.length - 1] = last + text
        } else {
          segment.push(text)
        }
      }
    })
  }
  return segments.filter((segment) => segment.length > 0)
}

/** Whether a segment only leads to another one: `/api/..` is `/`, and no value of `/api/[id]`. */
function isStep(segment: Segment): boolean {
  return segment.length === 1 && (segment[0] === '.' || segment[0] === '..')
}

/** `/report.pdf` is a file when no page has that address. */
function isFile(segments: readonly Segment[]): boolean {
  const last = segments.at(-1)?.at(-1)
  return typeof last === 'string' && /\.[a-z\d]+$/i.test(last)
}

function rankOf(name: string): number {
  return name.startsWith('[[...') ? 3 : name.startsWith('[...') ? 2 : name.startsWith('[') ? 1 : 0
}

/**
 * Whether the segments of an address are the ones of a page. A whole unknown segment is a value, so it belongs to a page
 * such as `[id]`. `isLoose` also lets a partly known segment be a fixed name.
 */
function fits(address: readonly Segment[], page: readonly string[], isLoose: boolean): boolean {
  for (const [index, name] of page.entries()) {
    const rank = rankOf(name)
    if (rank >= 2) {
      return rank === 3 || address.length > index
    }
    const segment = address[index]
    if (!segment || (rank === 0 && !isName(segment, name, isLoose))) {
      return false
    }
  }
  return address.length === page.length
}

function isName(segment: Segment, name: string, isLoose: boolean): boolean {
  if (!segment.includes(null)) {
    return segment[0] === name
  }
  // `${id}${query}` shows no text of a name, so it is a value as well.
  return isLoose && segment.some((part) => part !== null) && couldBe(segment, name)
}

/**
 * Whether a name has the known parts of a segment in their order. It takes the first place for each part and never goes
 * back, because a regular expression with many unknown parts can take minutes.
 */
function couldBe(segment: Segment, name: string): boolean {
  let end = 0
  for (const [index, part] of segment.entries()) {
    if (part === null) {
      continue
    }
    if (index === segment.length - 1) {
      return index === 0 ? name === part : name.length - part.length >= end && name.endsWith(part)
    }
    const start = index === 0 ? (name.startsWith(part) ? 0 : -1) : name.indexOf(part, end)
    if (start < 0) {
      return false
    }
    end = start + part.length
  }
  return true
}

/**
 * Whether the address can lead to the page when an unknown part is a fixed name, or has a slash or a query in it. It goes
 * from the last segment to the first and keeps the result for each place in the page, because trying every combination of
 * many unknown segments can take minutes.
 */
function canFit(address: readonly Segment[], page: readonly string[]): boolean {
  // Whether the segments that were read so far can lead to the rest of the page, for each place where that rest starts.
  let fitsFrom = [...page.map((name) => rankOf(name) === 3), true]
  for (const segment of [...address].reverse()) {
    const rest = fitsFrom
    fitsFrom = rest.map((_, index) => {
      const name = page[index]
      if (!name) {
        return false
      }
      const rank = rankOf(name)
      if (rank >= 2) {
        return true
      }
      if (!segment.includes(null)) {
        return (rank === 1 || segment[0] === name) && rest[index + 1] === true
      }
      if (rank === 0 && !couldBe(segment, name)) {
        // `/bikes${rest}` can be `/bikes/new`, where the unknown part starts after the name.
        const start = segment[0]
        if (typeof start !== 'string' || !name.startsWith(start)) {
          return false
        }
      }
      return rest.includes(true, index + 1)
    })
  }
  return fitsFrom[0] === true
}

/** The page that Next.js takes first: a fixed name, then `[id]`, `[...all]` and `[[...all]]`, from left to right. */
function best(targets: readonly Target[]): Target | undefined {
  return [...targets].sort((left, right) => {
    for (let index = 0; index < Math.max(left.segments.length, right.segments.length); index += 1) {
      const [a, b] = [left.segments[index], right.segments[index]]
      const difference = (a === undefined ? -1 : rankOf(a)) - (b === undefined ? -1 : rankOf(b))
      if (difference !== 0) {
        return difference
      }
    }
    return 0
  })[0]
}
