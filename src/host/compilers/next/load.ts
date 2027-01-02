import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { isMissingError, probeContainedFile, readContainedFile } from '../../contained-file'
import { inventory, isCode, isStyle } from '../../graph/discover'
import { createSourceHasher, type SourceHashes } from '../../graph/sourceHash'
import type { LoadReport } from '../../load-log'
import { atOnce, inTurns, StoppedError, type Steps } from '../../turns'
import type { FilePrints, LoadOptions, LoadResult, PagePartsSource, ReuseMap } from '../types'
import { assembleSteps } from './assemble'
import { inspectNextProject } from './project'
import { isMdx } from './routes'

export type LoadProjectResult = LoadResult

/** Largest stylesheet or MDX file, in bytes, that a load reads into memory. */
const TEXT_FILE_LIMIT = 1024 * 1024

/** Prints of files whose text does not count for the map. */
const LISTED = 'listed'
const UNREADABLE = 'unreadable'
const TOO_LARGE = 'too large'

/**
 * `reuse` can give a saved map once the files are read, and then nothing is parsed. The work is done in short turns, so the
 * app answers in between.
 */
export async function loadProject(
  root: string,
  report: LoadReport = () => undefined,
  reuse?: ReuseMap,
  { memory, signal }: LoadOptions = {}
): Promise<LoadProjectResult> {
  const check = inspectNextProject(root)
  if (!check.ok) {
    return { ok: false, error: check.error, code: check.code }
  }
  try {
    const read = await inTurns(readFiles(root, report), signal)
    const { texts, unreadable, prints } = read
    const saved = reuse?.(prints)
    if (saved) {
      // The text is read again only if someone needs a hash, so it does not stay in memory.
      const hashes = (): SourceHashes => createSourceHasher(saved.graph, atOnce(readFiles(root)).texts).hashes()
      return saved.changed === 0 ? { ...saved, hashes, parts: partsOfSaved(root, prints) } : saved
    }
    const assembled = await inTurns(assembleSteps(read, report, memory), signal)
    return { ok: true, ...assembled, unreadable, files: prints, ...createSourceHasher(assembled.graph, texts) }
  } catch (error) {
    if (error instanceof StoppedError) {
      return { ok: false, error: error.message, isStopped: true }
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'The project graph could not be loaded.'
    }
  }
}

/**
 * A saved map has no parts of its pages, so the first calls read and parse the code for them, one step each. `mapPrints`
 * tells what the map was made from. Parts of other code would not fit the map, so there are none then.
 */
function partsOfSaved(root: string, mapPrints: FilePrints): PagePartsSource {
  let parts: PagePartsSource | null = null
  let isStale = false
  const steps = (function* () {
    const read = yield* readFiles(root)
    const { prints } = read
    isStale = prints.size !== mapPrints.size || [...prints].some(([path, print]) => mapPrints.get(path) !== print)
    return isStale ? null : (yield* assembleSteps(read)).parts
  })()
  return {
    readNext() {
      if (!parts && !isStale) {
        const step = steps.next()
        if (!step.done) {
          return true
        }
        parts = step.value
      }
      return parts?.readNext() ?? false
    },
    of: (page) => parts?.of(page) ?? null,
    isStale: () => isStale
  }
}

type ReadFiles = {
  files: string[]
  sources: Array<[string, string]>
  texts: Array<[string, string]>
  tsconfig: string
  unreadable: string[]
  prints: FilePrints
}

/** Reads all that the map is made from. What is added here also needs a print, or a saved map is used for too long. */
function* readFiles(root: string, report: LoadReport = () => undefined): Steps<ReadFiles> {
  const listed = inventory(root)
  report('list', listed.files.length, listed.files.length)
  const unreadable = new Set(listed.unreadable)
  const prints: FilePrints = new Map(listed.unreadable.map((path) => [path, UNREADABLE]))
  const files: string[] = []
  const sources: Array<[string, string]> = []
  const texts: Array<[string, string]> = []
  for (const [index, path] of listed.files.entries()) {
    yield
    if (index > 0) {
      report('read', index, listed.files.length)
    }
    const full = join(root, path)
    if (!isCode(path)) {
      const read = isTextFile(path)
        ? readContainedFile(root, full, { maxBytes: TEXT_FILE_LIMIT, refuseLink: true })
        : probeContainedFile(root, full, { refuseLink: true })
      if (read.status === 'missing') {
        continue
      }
      // An oversized stylesheet or MDX file stays in the graph without a doc or a source hash.
      files.push(path)
      if (read.status === 'unreadable') {
        unreadable.add(path)
        prints.set(path, UNREADABLE)
      } else if (read.status === 'ok' && read.text !== undefined) {
        texts.push([path, read.text])
        prints.set(path, printOf(read.text))
      } else {
        prints.set(path, read.status === 'ok' ? LISTED : TOO_LARGE)
      }
      continue
    }
    const read = readContainedFile(root, full, { refuseLink: true })
    if (read.status === 'missing') {
      continue
    }
    files.push(path)
    if (read.status !== 'ok') {
      unreadable.add(path)
      prints.set(path, UNREADABLE)
      sources.push([path, ''])
      continue
    }
    sources.push([path, read.text])
    texts.push([path, read.text])
    prints.set(path, printOf(read.text))
  }
  const tsconfig = readConfig(root, unreadable, prints)
  report('read', listed.files.length, listed.files.length)
  return { files, sources, texts, tsconfig, unreadable: [...unreadable].sort(), prints }
}

function printOf(text: string): string {
  return createHash('sha256').update(text).digest('base64url')
}

function readConfig(root: string, unreadable: Set<string>, prints: FilePrints): string {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const text = readRegularText(root, name, unreadable)
    if (text !== null) {
      prints.set(name, printOf(text))
      return text
    }
    if (unreadable.has(name)) {
      prints.set(name, UNREADABLE)
    }
  }
  return ''
}

function readRegularText(root: string, name: string, unreadable: Set<string>): string | null {
  const path = join(root, name)
  try {
    const stat = lstatSync(path)
    if (!stat.isFile()) {
      return null
    }
  } catch (error) {
    if (isMissingError(error)) {
      return null
    }
    unreadable.add(name)
    return null
  }
  const read = readContainedFile(root, path, { refuseLink: true })
  if (read.status === 'ok') {
    return read.text
  }
  if (read.status === 'unreadable') {
    unreadable.add(name)
  }
  return null
}

function isTextFile(path: string): boolean {
  return isStyle(path) || isMdx(path)
}
