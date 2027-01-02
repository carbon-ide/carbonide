import type { ParsedExport, ParsedFile, ParsedImport } from './parse'
import type { NameTarget } from './uses'

/**
 * What a name stands for across files: an entry of one file, or a whole file for `import * as`. It is a circle when the
 * name only leads back to itself.
 */
type Found = Declared | { file: string } | Outside | 'unknown' | 'circle'
export type NameEntry ={ path: string } & ({ fn: number } | { class: string })
/** What a file declares by the name `local`. Only functions and classes have an entry. */
type Declared = { path: string; local: string; entry: NameEntry | null }
/** A name that comes from a package. */
type Outside = { from: string; source: string }
type Declaration = Declared | { file: string } | Outside

export type Linker = {
  /** The function or class that a name stands for. Null when the code does not show which one it is. */
  link: (path: string, target: NameTarget | null) => NameEntry | null
  /** Where an imported name is declared, whatever it is. */
  declarationOf: (path: string, imported: string) => Declaration | null
  /** Where a name that a file exports is declared. */
  exportOf: (path: string, name: string) => Declaration | null
}

/** What each name of a file turned out to be during one lookup. It is a circle while the name is still being followed. */
type Seen = Map<string, Found | null>

type ImportTarget = Extract<NameTarget, { import: string }>

type FileNames = {
  imports: Map<string, ParsedImport>
  exports: Map<string, ParsedExport>
  /** The files of `export * from`. */
  stars: string[]
}

/**
 * Follows names to what they stand for, also through files that pass them on.
 *
 * `resolveFile` gives the project file behind the text of an import, or null for a package.
 */
export function createLinker(
  files: readonly ParsedFile[],
  resolveFile: (from: string, spec: string) => string | null
): Linker {
  const namesByFile = new Map(files.map((file) => [file.path, namesOf(file)]))
  const cache = new Map<string, Declaration | null>()

  function follow(path: string, target: ImportTarget, seen: Seen): Found {
    const imported = namesByFile.get(path)?.imports.get(target.import)
    let found: Found = imported ? fromFile(path, imported, seen) : 'unknown'
    for (const name of target.path) {
      // Only a whole file has names that can be read from it. A method of an object can be anything.
      if (typeof found === 'string' ||!('file' in found)) {
        return 'unknown'
      }
      found = exportOf(found.file, name, seen) ?? 'unknown'
    }
    return found
  }

  function fromFile(path: string, { from, source }: { from: string; source: string }, seen: Seen): Found {
    const file = resolveFile(path, from)
    if (file === null) {
      return { from, source }
    }
    return source === '*' ? { file } : (exportOf(file, source, seen) ?? 'unknown')
  }

  /**
   * Null when the file does not export the name. `seen` ends a circle of files that pass a name on, and gives the same
   * result again when two ways lead to one name.
   */
  function exportOf(path: string, name: string, seen: Seen): Found | null {
    const key = `${path}\0${name}`
    const known = seen.get(key)
    if (known !== undefined) {
      return known
    }
    seen.set(key, 'circle')
    const found = findExport(path, name, seen)
    seen.set(key, found)
    return found
  }

  function findExport(path: string, name: string, seen: Seen): Found | null {
    const names = namesByFile.get(path)
    if (!names) {
      return null
    }
    const own = names.exports.get(name)
    if (own) {
      if ('from' in own) {
        return fromFile(path, own, seen)
      }
      const { target, local } = own
      return target && 'import' in target
        ? follow(path, target, seen)
        : { path, local, entry: target && { path, ...target } }
    }
    if (name === 'default') {
      return null
    }
    let found: Found | null = null
    for (const spec of names.stars) {
      const file = resolveFile(path, spec)
      const next = file === null ? null : exportOf(file, name, seen)
      if (next === null) {
        continue
      }
      // A circle adds nothing of its own, so it gives way to what another file exports.
      if (found === null || found === 'circle') {
        found = next
      } else if (next !== 'circle' && keyOf(next) !== keyOf(found)) {
        // Two files that export different things by one name cancel each other out.
        return 'unknown'
      }
    }
    return found
  }

  function imported(path: string, target: ImportTarget): Declaration | null {
    const key = [path, target.import, ...target.path].join('\0')
    let found = cache.get(key)
    if (found === undefined) {
      found = known(follow(path, target, new Map()))
      cache.set(key, found)
    }
    return found
  }

  return {
    link: (path, target) => {
      if (target === null || !('import' in target)) {
        return target && { path, ...target }
      }
      const found = imported(path, target)
      return found && 'entry' in found ? found.entry : null
    },
    declarationOf: (path, name) => imported(path, { import: name, path: [] }),
    exportOf: (path, name) => known(exportOf(path, name, new Map()))
  }
}

function known(found: Found | null): Declaration | null {
  return typeof found === 'string' ? null : found
}

function keyOf(found: Found): string {
  return JSON.stringify(found)
}

function namesOf({ importedNames, exports }: ParsedFile): FileNames {
  return {
    imports: new Map(importedNames.map((item) => [item.name, item])),
    exports: new Map(exports.filter(({ name }) => name !== '*').map((item) => [item.name, item])),
    stars: exports.flatMap((item) => (item.name === '*' && 'from' in item ? [item.from] : []))
  }
}
