import { createPattern, type Pattern } from '../../graph/patterns'
import type { TextPart } from '../../graph/values'

/** Values for the `[id]` of a page. A pattern that treats them differently does not clearly cover the page. */
const VALUES = ['7', 'some-name', 'Ab3xY9']

/**
 * Addresses that a page can have. A page without variable parts has exactly one. The others get a few usual values, so
 * a check for `/bikes/new` says nothing about `/bikes/[id]`.
 */
export function addressesOfPage(url: string): string[] {
  const names = url.split('/').filter(Boolean)
  if (!names.some((name) => name.startsWith('['))) {
    return [url]
  }
  const addresses = VALUES.map((value) => {
    const parts = names.map((name) => (/^\[\[?\.\.\./.test(name) ? `${value}/${value}` : name.startsWith('[') ? value : name))
    return `/${parts.join('/')}`
  })
  const last = names.at(-1) ?? ''
  const start = names.slice(0, -1).map((name) => (name.startsWith('[') ? 'some-name' : name))
  // `[[...all]]` also opens without a part, and both kinds open with only one.
  return [
    ...addresses,
    ...(last.includes('...') ? [`/${[...start, 'some-name'].join('/')}`] : []),
    ...(last.startsWith('[[') ? [`/${start.join('/')}`] : [])
  ]
}

/** Addresses that one with unknown parts, written as `*`, can be. */
export function samplesOf(address: string): string[] {
  return address.includes('*') ? VALUES.map((value) => address.replaceAll('*', value)) : [address]
}

/**
 * The pattern of a `matcher` or of the `source` of a redirect, such as `/bikes/:path*` or `/((?!api|_next).*)`. Null when
 * it cannot be read.
 */
export function pathPattern(source: string): Pattern | null {
  if (!source.startsWith('/')) {
    return null
  }
  let out = ''
  let index = 0
  while (index < source.length) {
    const rest = source.slice(index)
    const token = /^(\/?)(?::(\w+))?/.exec(rest)
    const slash = token?.[1] ?? ''
    const isNamed = token?.[2] !== undefined
    const start = index + (token?.[0].length ?? 0)
    const group = source[start] === '(' ? groupAt(source, start) : null
    if (!isNamed && source[start] !== '(') {
      const char = source[index] === '\\' ? source[index + 1] : source[index]
      if (char === undefined || /[{}*+?:)]/.test(source[index] ?? '')) {
        return null
      }
      out += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      index += source[index] === '\\' ? 2 : 1
      continue
    }
    if (source[start] === '(' && group === null) {
      return null
    }
    index = start + (group?.length ?? 0)
    const inner = group ? `(?:${group.slice(1, -1)})` : '[^/]+'
    const sign = /^[*+?]/.exec(source.slice(index))?.[0] ?? ''
    index += sign.length
    if (sign === '' || sign === '?') {
      out += `(?:${slash}${inner})${sign}`
    } else if (group || slash === '') {
      return null
    } else {
      // One part or more, up to the end. The parts are not told apart, so this cannot take long.
      out += `(?:/[^/].*)${sign === '*' ? '?' : ''}`
    }
  }
  return createPattern(`^${out}/?$`)
}

/** A group with the groups inside it, from its first to its last parenthesis. */
function groupAt(source: string, start: number): string | null {
  let depth = 0
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === '\\') {
      index += 1
    } else if (source[index] === '(') {
      depth += 1
    } else if (source[index] === ')') {
      depth -= 1
      if (depth === 0) {
        return source.slice(start, index + 1)
      }
    }
  }
  return null
}

/** The address behind the `destination` of a redirect. What `:id` stands for is only known when the app runs. */
export function destinationParts(destination: string): TextPart[] {
  if (/^[a-z][a-z\d+.-]*:/i.test(destination)) {
    return [destination]
  }
  const [path = '', ...query] = destination.split('?')
  const parts = path.split(/(:\w+(?:\([^)]*\))?[*+?]?)/).flatMap((part): TextPart[] => {
    if (!/^:\w/.test(part)) {
      return part ? [part] : []
    }
    // `:path*` can be several parts of an address, so it does not show which page opens.
    return /[*+]$/.test(part) ? [null, null] : [null]
  })
  return query.length > 0 ? [...parts, '?'] : parts
}
