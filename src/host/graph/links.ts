import type { ParsedExport, ParsedFile, ParsedImport } from './parse'
import type { NameTarget } from './uses'

/** What a name stands for across files: an entry of one file, or a whole file for `import * as`. */
type Found = NameEntry | { file: string } | 'unknown'
type NameEntry = { path: string } & ({ fn: number } | { class: string })

type FileNames = {
  imports: Map<string, ParsedImport>
  exports: Map<string, ParsedExport>
  /** The files of `export * from`. */
  stars: string[]
}

/**
 * Follows names to the function or class that they stand for, also through files that pass them on. The result is null
 * when the code does not show which one it is.
 *
 * `resolveFile` gives the project file behind the text of an import, or null for a package.
 */
export function createLinker(
  files: readonly ParsedFile[],
  resolveFile: (from: string, spec: string) => string | null
): (path: string, target: NameTarget | null) => NameEntry | null {
  const namesByFile = new Map(files.map((file) => [file.path, namesOf(file)]))
  const cache = new Map<string, Found | null>()

  function follow(path: string, target: NameTarget, seen: Set<string>): Found {
    if (!('import' in target)) {
      return { path, ...target }
    }
    const imported = namesByFile.get(path)?.imports.get(target.import)
    let found = imported ? fromFile(path, imported, seen) : 'unknown'
    for (const name of target.path) {
      // Only a whole file has names that can be read from it. A method of an object can be anything.
      if (found === 'unknown' || !('file' in found)) {
        return 'unknown'
      }
      found = exportOf(found.file, name, seen) ?? 'unknown'
    }
    return found
  }

  function fromFile(path: string, { from, source }: { from: string; source: string }, seen: Set<string>): Found {
    const file = resolveFile(path, from)
    if (file === null) {
      return 'unknown'
    }
    return source === '*' ? { file } : (exportOf(file, source, seen) ?? 'unknown')
  }

  /** Null when the file does not export the name. `seen` ends a circle of files that pass a name on. */
  function exportOf(path: string, name: string, seen: Set<string>): Found | null {
    const key = `${path}\0${name}`
    const names = namesByFile.get(path)
    if (!names || seen.has(key)) {
      return null
    }
    seen.add(key)
    const own = names.exports.get(name)
    if (own) {
      if ('from' in own) {
        return fromFile(path, own, seen)
      }
      return own.target ? follow(path, own.target, seen) : 'unknown'
    }
    if (name === 'default') {
      return null
    }
    let found: Found | null = null
    for (const spec of names.stars) {
      const file = resolveFile(path, spec)
      const next = file === null ? null : exportOf(file, name, seen)
      // Two files that export different things by one name cancel each other out.
      if (next !== null && found !== null && keyOf(next) !== keyOf(found)) {
        return 'unknown'
      }
      found ??= next
    }
    return found
  }

  return (path, target) => {
    if (target === null) {
      return null
    }
    let found: Found | null | undefined
    if ('import' in target) {
      const key = [path, target.import, ...target.path].join('\0')
      found = cache.get(key)
      if (found === undefined) {
        found = follow(path, target, new Set())
        cache.set(key, found)
      }
    } else {
      found = { path, ...target }
    }
    return found === null || found === 'unknown' || 'file' in found ? null : found
  }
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
