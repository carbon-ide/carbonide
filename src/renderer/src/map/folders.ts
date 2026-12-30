/** More files than this are too many to read at once, so the map then shows folders. */
export const MAX_FILE_CARDS = 60

/** The part of the project on the map. The whole project has an empty folder. */
export type Scope = {
  folder: string
  /** Only the files in the folder itself. Its folders have cards of their own. */
  direct: boolean
}

export const WHOLE_PROJECT: Scope = { folder: '', direct: false }

export function scopeId({ folder, direct }: Scope): string {
  return direct ? `${folder}/*` : folder
}

export function folderOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

export function isInScope(path: string, { folder, direct }: Scope): boolean {
  return direct ? folderOf(path) === folder : folder === '' || path.startsWith(`${folder}/`)
}

export type Folder = Scope & {
  /** The paths of the files that the card stands for. */
  paths: string[]
}

/** Puts the files into folders, each named by `depth` parts of its path. Files with fewer parts stay in their own folder. */
function groupAt(paths: string[], depth: (path: string) => number): Folder[] {
  const folders = new Map<string, Folder>()
  for (const path of paths) {
    const parts = path.split('/').slice(0, -1)
    const wanted = depth(path)
    const folder = parts.slice(0, wanted).join('/')
    const direct = parts.length < wanted
    const id = scopeId({ folder, direct })
    const known = folders.get(id)
    if (known) {
      known.paths.push(path)
    } else {
      folders.set(id, { folder, direct, paths: [path] })
    }
  }
  const parents = new Set<string>()
  for (const { folder } of folders.values()) {
    const parts = folder.split('/')
    parts.forEach((_, index) => index > 0 && parents.add(parts.slice(0, index).join('/')))
  }
  // Without folders of its own beside it, the card stands for the whole folder.
  return [...folders.values()].map((folder) => ({
    ...folder,
    direct: folder.direct && (folder.folder === '' || parents.has(folder.folder))
  }))
}

/**
 * The folders that stand for the files of a scope, or null when the files themselves fit on the map. The whole project
 * starts two folders deep, and three below `src`. Each opened folder goes one deeper, and passes the ones that have
 * nothing beside them.
 */
export function foldersIn(paths: string[], scope: Scope): Folder[] | null {
  if (paths.length <= MAX_FILE_CARDS || scope.direct) {
    return null
  }
  const deepest = Math.max(...paths.map((path) => path.split('/').length - 1))
  const start = scope.folder === '' ? 2 : scope.folder.split('/').length + 1
  // Without folders that deep, the ones that there are still stand for their files.
  for (let depth = Math.min(start, deepest); depth <= deepest; depth += 1) {
    const folders = groupAt(paths, (path) => (scope.folder === '' && path.startsWith('src/') ? depth + 1 : depth))
    if (folders.length > 1) {
      return folders.sort((a, b) => (scopeId(a) < scopeId(b) ? -1 : 1))
    }
  }
  return null
}

/**
 * The deepest scope that has a card for each of the files, and those cards. Files that fit on the map together show as
 * themselves, and files of several folders as the folders that hold them.
 */
export function placeOfFiles(paths: string[], files: string[]): { scope: Scope; cards: string[] } {
  let scope = WHOLE_PROJECT
  for (;;) {
    const inside = paths.filter((entry) => isInScope(entry, scope))
    const folders = foldersIn(inside, scope)
    if (!folders) {
      return { scope, cards: files.filter((path) => inside.includes(path)) }
    }
    const holding = folders.filter((folder) => files.some((path) => folder.paths.includes(path)))
    const [next] = holding
    if (!next || holding.length > 1 || scopeId(next) === scopeId(scope)) {
      return { scope, cards: holding.map(scopeId) }
    }
    scope = { folder: next.folder, direct: next.direct }
  }
}

/** The folders to open, from the whole project on, until the file itself is on the map. */
export function scopeOfFile(paths: string[], path: string): Scope {
  return placeOfFiles(paths, [path]).scope
}

/** The name on the card of a folder. */
export function folderLabel({ folder, direct }: Scope): string {
  return folder || (direct ? 'project files' : 'project')
}

/** The way back from a scope, the outermost first. */
export function scopeTrail(scope: Scope): Array<{ label: string; scope: Scope }> {
  const parts = scope.folder ? scope.folder.split('/') : []
  const trail = parts.map((label, index) => ({
    label,
    scope: { folder: parts.slice(0, index + 1).join('/'), direct: false }
  }))
  return scope.direct ? [...trail, { label: 'own files', scope }] : trail
}
