import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { isMissingError, probeContainedFile, readContainedFile } from '../../contained-file'
import { inventory, isCode, isStyle } from '../../graph/discover'
import { createSourceHasher } from '../../graph/sourceHash'
import type { LoadReport } from '../../load-log'
import type { LoadResult } from '../types'
import { assemble } from './assemble'
import { inspectNextProject } from './project'
import { isMdx } from './routes'

export type LoadProjectResult = LoadResult

/** Largest stylesheet or MDX file, in bytes, that a load reads into memory. */
const TEXT_FILE_LIMIT = 1024 * 1024

export async function loadProject(root: string, report: LoadReport = () => undefined): Promise<LoadProjectResult> {
  const check = inspectNextProject(root)
  if (!check.ok) {
    return { ok: false, error: check.error, code: check.code }
  }
  try {
    const listed = inventory(root)
    report('list', listed.files.length, listed.files.length)
    const unreadable = new Set(listed.unreadable)
    const files: string[] = []
    const sources: Array<[string, string]> = []
    const texts: Array<[string, string]> = []
    for (const [index, path] of listed.files.entries()) {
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
        } else if (read.status === 'ok' && read.text !== undefined) {
          texts.push([path, read.text])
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
        sources.push([path, ''])
        continue
      }
      sources.push([path, read.text])
      texts.push([path, read.text])
    }
    const tsconfig = readConfig(root, unreadable)
    report('read', listed.files.length, listed.files.length)
    const graph = assemble(files, sources, tsconfig, texts, report)
    return {
      ok: true,
      graph,
      unreadable: [...unreadable].sort(),
      ...createSourceHasher(graph, texts)
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'The project graph could not be loaded.'
    }
  }
}

function readConfig(root: string, unreadable: Set<string>): string {
  return (
    readRegularText(root, 'tsconfig.json', unreadable) ??
    readRegularText(root, 'jsconfig.json', unreadable) ??
    ''
  )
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
