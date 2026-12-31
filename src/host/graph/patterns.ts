/** More of these in one alternative can take very long, because every way to share out the text is tried. */
const MAX_REPEATS = 3

export type Pattern = { test: (text: string) => boolean }

/**
 * A regular expression from the code of the project. Null when it is not valid, or when it could take very long: a
 * repeated group, as in `(a+)+`, or many repeats in one alternative.
 */
export function createPattern(source: string, flags = ''): Pattern | null {
  // One part of an address after its slash can be shared out in one way only. What is escaped or stands in brackets is one
  // character, so its signs mean nothing.
  const plain = source
    .replace(/\/\[\^\/\]\+/g, 'x')
    .replace(/\\./g, 'x')
    .replace(/\[[^\]]*\]/g, 'x')
  const isSlow =
    /\)[*+{]/.test(plain) || plain.split('|').some((part) => (part.match(/[*+{]/g) ?? []).length > MAX_REPEATS)
  if (isSlow) {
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
