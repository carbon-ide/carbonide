import type { ParsedFile } from '../graph/parse'

/**
 * What following the links of one page, layout or `middleware` gave, as texts that many of them share. `checks` are the
 * questions about the project that were asked on the way, with their answers. While all answers are the same, `found` is
 * what another read would give.
 */
export type RememberedOrigin = { checks: readonly string[]; found: readonly string[] }

/**
 * What a read of a project can use again. It has no syntax trees and no source text, and after a finished read nothing of
 * files that are gone. Each entry says by itself whether it still holds, so an old one does no harm.
 */
export type Remembered = {
  /** `print` is the one of the text that was parsed. */
  files: ReadonlyMap<string, { print: string; parsed: ParsedFile }>
  origins: ReadonlyMap<string, RememberedOrigin>
}

export type LoadMemory = {
  get: () => Remembered
  set: (next: Remembered) => void
}

/** `restore` gives what was saved. It is only asked when a read needs it. */
export function createLoadMemory(restore: () => Remembered | null = () => null): LoadMemory {
  let current: Remembered | null = null
  return {
    get: () => (current ??= restore() ?? { files: new Map(), origins: new Map() }),
    set(next) {
      current = next
    }
  }
}
