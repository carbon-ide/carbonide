/** More of these one after another can take very long, because every way to share out the text is tried. */
const MAX_REPEATS = 3

export type Pattern = { test: (text: string) => boolean }

/**
 * A regular expression from the code of the project. Null when it is not valid, or when it could take very long: a
 * repeated group, as in `(a+)+`, or many repeats one after another, also in groups as in `(a*|b)(a*|b)`.
 */
export function createPattern(source: string, flags = ''): Pattern | null {
  // One part of an address after its slash can be shared out in one way only. What is escaped or stands in brackets is one
  // character, so its signs mean nothing.
  const plain = source
    .replace(/\/\[\^\/\]\+/g, 'x')
    .replace(/\\./g, 'x')
    .replace(/\[[^\]]*\]/g, 'x')
  if (/\)[*+{]/.test(plain) || repeatsIn(plain) > MAX_REPEATS) {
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

/** The most repeats that one way through a pattern has. Of the alternatives of a group, only the longest one counts. */
function repeatsIn(plain: string): number {
  type Group = { most: number; current: number }
  const total = ({ most, current }: Group): number => Math.max(most, current)
  let group: Group = { most: 0, current: 0 }
  const around: Group[] = []
  for (const sign of plain) {
    if (sign === '(') {
      around.push(group)
      group = { most: 0, current: 0 }
    } else if (sign === ')') {
      // Without a group around it, the pattern is not valid.
      const outer = around.pop() ?? { most: 0, current: 0 }
      group = { ...outer, current: outer.current + total(group) }
    } else if (sign === '|') {
      group = { most: total(group), current: 0 }
    } else if (/[*+{]/.test(sign)) {
      group.current += 1
    }
  }
  return total(group)
}
