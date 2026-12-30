import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  LAYOUT_VERSION,
  isLayoutPositions,
  type LayoutFile,
  type LayoutLoad,
  type LayoutPositions
} from '../shared/graph'

const EMPTY_LAYOUT: LayoutFile = { version: LAYOUT_VERSION, canvases: {} }

export function projectLayoutHash(projectRoot: string): string {
  return folderHash(realProjectPath(projectRoot))
}

/** For a path that is already resolved. */
export function folderHash(folder: string): string {
  return createHash('sha256').update(folder).digest('hex')
}

export function layoutFilePath(userDataDir: string, projectRoot: string): string {
  return join(userDataDir, 'layouts', `${projectLayoutHash(projectRoot)}.json`)
}

export function readProjectLayout(userDataDir: string, projectRoot: string): LayoutLoad {
  return readLayoutFile(layoutFilePath(userDataDir, projectRoot))
}

function readLayoutFile(path: string): LayoutLoad {
  if (!pathExists(path)) {
    return { ...EMPTY_LAYOUT, canvases: {}, notices: [], writable: true }
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return damagedLayout(path, 'Saved positions could not be read.')
  }
  const text = readFileSync(path, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return damagedLayout(path, 'Saved positions could not be read.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return damagedLayout(path, 'Saved positions could not be read.')
  }
  const record = parsed as { version?: unknown; canvases?: unknown }
  if (typeof record.version === 'number' && Number.isInteger(record.version) && record.version > LAYOUT_VERSION) {
    const notice = `Saved positions use a newer format and were left unchanged at ${path}. Cards you move now will not be saved.`
    console.error(notice)
    return { ...EMPTY_LAYOUT, canvases: {}, notices: [notice], writable: false }
  }
  if (record.version !== LAYOUT_VERSION || !isCanvasMap(record.canvases)) {
    return damagedLayout(path, 'Saved positions could not be read.')
  }
  return {
    version: LAYOUT_VERSION,
    canvases: record.canvases,
    notices: [],
    writable: true
  }
}

export function writeProjectLayoutCanvas(
  userDataDir: string,
  projectRoot: string,
  canvas: string,
  positions: LayoutPositions
): LayoutLoad {
  if (!canvas) {
    throw new Error('Layout positions were not valid.')
  }
  if (!isLayoutPositions(positions)) {
    throw new Error('Layout positions were not valid.')
  }
  const path = layoutFilePath(userDataDir, projectRoot)
  const current = readLayoutFile(path)
  if (!current.writable) {
    throw new Error(current.notices[0] ?? 'Saved positions could not be saved.')
  }
  const next: LayoutFile = {
    version: LAYOUT_VERSION,
    canvases: {
      ...current.canvases,
      [canvas]: { ...positions }
    }
  }
  if (Object.keys(positions).length === 0) {
    delete next.canvases[canvas]
  }
  writeJsonFile(path, JSON.stringify(next, null, 2))
  return { ...next, notices: current.notices, writable: true }
}

function realProjectPath(projectRoot: string): string {
  try {
    return realpathSync(projectRoot)
  } catch {
    return resolve(projectRoot)
  }
}

function isCanvasMap(value: unknown): value is Record<string, LayoutPositions> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  return Object.entries(value as Record<string, unknown>).every(
    ([key, positions]) => key.length > 0 && isLayoutPositions(positions)
  )
}

function damagedLayout(path: string, reason: string): LayoutLoad {
  const aside = setAside(path)
  if (aside === 'missing') {
    const notice = `${reason} The damaged file at ${path} is no longer there.`
    console.error(notice)
    return {
      ...EMPTY_LAYOUT,
      canvases: {},
      notices: [notice],
      writable: true
    }
  }
  const notice = aside
    ? `${reason} The damaged file was set aside at ${aside}.`
    : `${reason} The damaged file at ${path} could not be set aside. Cards you move now will not be saved.`
  console.error(notice)
  return {
    ...EMPTY_LAYOUT,
    canvases: {},
    notices: [notice],
    writable: Boolean(aside)
  }
}

/** Moves a damaged file out of the way. Returns its new path, or null when it could not be moved. */
export function setAside(path: string): string | 'missing' | null {
  let aside = `${path}.damaged`
  if (pathExists(aside)) {
    aside = `${path}.${randomUUID()}.damaged`
  }
  try {
    renameSync(path, aside)
    return aside
  } catch {
    return pathExists(path) ? null : 'missing'
  }
}

/** Replaces the file as a whole, so a crash never leaves half of it. */
export function writeJsonFile(path: string, json: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, `${json}\n`, { encoding: 'utf8', flag: 'wx' })
    renameSync(temp, path)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      // The first error says why the file was not saved.
    }
    throw error
  }
}

export function pathExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}
