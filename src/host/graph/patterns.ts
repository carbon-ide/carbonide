/** With more ways to match a text, a pattern can take very long, because every one of them is tried. */
const MAX_WAYS = 10_000_000
/** How many ways a repeat counts for. */
const REPEAT_WAYS = 100

export type Pattern = { test: (text: string) => boolean }

/**
 * A regular expression from the code of the project. Null when it is not valid, or when it could take very long: a
 * repeated group, as in `(a+)+`, or many repeats, optional parts or alternatives one after another, as in
 * `(a*|b)(a?|b)`.
 */
export function createPattern(source: string, flags = ''): Pattern | null {
  // One part of an address after its slash can be shared out in one way only. What is escaped or stands in brackets is one
  // character, so its signs mean nothing.
  const plain = source
    .replace(/\/\[\^\/\]\+/g, 'x')
    .replace(/\\./g, 'x')
    .replace(/\[[^\]]*\]/g, 'x')
  if (/\)[*+{]/.test(plain) || waysIn(plain) > MAX_WAYS) {
    return null
  }
  try {
    // With `g` or `y`, the result would depend on the call before.
    const pattern = new RegExp(source, flags.replace(/[gy]/g, ''))
    return { test: (text) => pattern.test(text) }
  } catch {
    return null
  }
}

/** About how many ways a pattern has to match. Parts one after another multiply them, and alternatives add them up. */
function waysIn(plain: string): number {
  type Group = { others: number; current: number }
  const total = ({ others, current }: Group): number => others + current
  let group: Group = { others: 0, current: 1 }
  const around: Group[] = []
  let last = ''
  for (const sign of plain) {
    if (sign === '(') {
      around.push(group)
      group = { others: 0, current: 1 }
    } else if (sign === ')') {
      // Without a group around it, the pattern is not valid.
      const outer = around.pop() ?? { others: 0, current: 1 }
      group = { ...outer, current: outer.current * total(group) }
    } else if (sign === '|') {
      group = { others: total(group), current: 1 }
    } else if (/[*+{]/.test(sign)) {
      group.current *= REPEAT_WAYS
    } else if (sign === '?' && !/[(*+?}]/.test(last)) {
      // After these signs, it belongs to a group such as `(?:` or to a repeat such as `*?`.
      group.current *= 2
    }
    last = sign
  }
  return total(group)
}
