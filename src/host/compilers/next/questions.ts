import type { Linker } from '../../graph/links'
import type { Remembered, RememberedOrigin } from '../memory'
import type { FilePrints } from '../types'

type Project = {
  sources: ReadonlyMap<string, string>
  prints: FilePrints
  linker: Pick<Linker, 'declarationOf' | 'exportOf'>
  resolveFile: (from: string, spec: string) => string | null
  /** The files that are followed, by what they can lead to. */
  followed: Record<Followed, ReadonlySet<string>>
  /** A text that is different when other addresses are tried in `middleware`. */
  addresses: string
}

export type Followed = 'opens' | 'answers' | 'either'

/** The ways in which reading the links of a page can learn something about the project. There is no other one. */
export type Asked = {
  sources: Pick<ReadonlyMap<string, string>, 'get'>
  linker: Pick<Linker, 'declarationOf' | 'exportOf'>
  resolveFile: (from: string, spec: string) => string | null
  followed: (kind: Followed) => Pick<ReadonlySet<string>, 'has'>
  addresses: () => void
}

/**
 * Notes what the reading of each origin asks about the project, and uses an earlier result only while every answer is the
 * same. An answer also changes when a file is new, gone or renamed, because then an import can lead to another file.
 */
export function createQuestions(project: Project, before: Remembered | null) {
  const { sources, prints, linker, followed } = project
  /** What a name leads to, without what only the map needs. */
  const place = (found: ReturnType<Linker['declarationOf']>): unknown =>
    found && 'local' in found ? { path: found.path, local: found.local } : found
  const answers: Record<string, (first: string, second: string) => unknown> = {
    text: (path) => prints.get(path) ?? null,
    import: (path, name) => place(linker.declarationOf(path, name)),
    export: (path, name) => place(linker.exportOf(path, name)),
    file: (from, spec) => project.resolveFile(from, spec),
    opens: (path) => followed.opens.has(path),
    answers: (path) => followed.answers.has(path),
    either: (path) => followed.either.has(path),
    addresses: () => project.addresses
  }
  /** Most pages ask the same, so each question is answered once. */
  const known = new Map<string, boolean>()
  let texts: Map<string, string> | null = null

  function holds(check: string): boolean {
    let isSame = known.get(check)
    if (isSame === undefined) {
      const [kind, first, second, answer] = JSON.parse(check) as [string, string, string, unknown]
      isSame = JSON.stringify(answers[kind]?.(first, second)) === JSON.stringify(answer)
      known.set(check, isSame)
    }
    return isSame
  }

  /** Gives the same string for the same text, so what many pages share is in memory once. */
  function shared(text: string): string {
    if (!texts) {
      texts = new Map()
      for (const { checks, found } of before?.origins.values() ?? []) {
        for (const item of [...checks, ...found]) {
          texts.set(item, item)
        }
      }
    }
    const kept = texts.get(text)
    if (kept === undefined) {
      texts.set(text, text)
    }
    return kept ?? text
  }

  return {
    /** What was found before, if it still holds. */
    known(key: string): RememberedOrigin | null {
      const origin = before?.origins.get(key)
      return origin?.checks.every(holds) ? origin : null
    },
    /** Starts the reading of one origin. */
    start(): { asked: Asked; end: (found: readonly string[]) => RememberedOrigin } {
      const checks = new Set<string>()
      const note = (kind: string, first: string, second: string, answer: unknown): void => {
        // Without a memory nobody asks for them.
        if (before) {
          checks.add(JSON.stringify([kind, first, second, answer]))
        }
      }
      return {
        asked: {
          sources: {
            get(path) {
              note('text', path, '', prints.get(path) ?? null)
              return sources.get(path)
            }
          },
          linker: {
            declarationOf(path, name) {
              const found = linker.declarationOf(path, name)
              note('import', path, name, place(found))
              return found
            },
            exportOf(path, name) {
              const found = linker.exportOf(path, name)
              note('export', path, name, place(found))
              return found
            }
          },
          resolveFile(from, spec) {
            const found = project.resolveFile(from, spec)
            note('file', from, spec, found)
            return found
          },
          followed: (kind) => ({
            has(path) {
              const isFollowed = followed[kind].has(path)
              note(kind, path, '', isFollowed)
              return isFollowed
            }
          }),
          addresses: () => note('addresses', '', '', project.addresses)
        },
        end: (found) => ({ checks: [...checks].map(shared), found: before ? found.map(shared) : found })
      }
    }
  }
}
