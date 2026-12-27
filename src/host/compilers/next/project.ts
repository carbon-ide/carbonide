import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readContainedFile } from '../../contained-file'
import { DETECT_CODE, type DetectResult } from '../types'

export type NextProjectCheck = DetectResult

const DEPENDENCY_KEYS = ['dependencies', 'devDependencies', 'peerDependencies'] as const

function hasNextDependency(json: unknown): boolean {
  if (!json || typeof json !== 'object') {
    return false
  }

  const record = json as Record<string, unknown>
  for (const key of DEPENDENCY_KEYS) {
    const group = record[key]
    if (group && typeof group === 'object' && 'next' in (group as Record<string, unknown>)) {
      return true
    }
  }
  return false
}

const MAX_MANIFEST_BYTES = 1_000_000

/** Text files, and the usual names without an ending. */
const NOT_CODE = /\.(?:mdx?|txt)$|^(?:authors|changelog|contributing|copying|licen[cs]e|notice|readme)$/i

/** A git repository without any code yet, which an agent can fill. Only the entries in its root count. */
export function isNewRepository(root: string): boolean {
  try {
    const entries = readdirSync(root, { withFileTypes: true })
    return (
      entries.some((entry) => entry.name === '.git' && entry.isDirectory()) &&
      entries.every((entry) => entry.name.startsWith('.') || (!entry.isDirectory() && NOT_CODE.test(entry.name)))
    )
  } catch {
    return false
  }
}

export function inspectNextProject(root: string): NextProjectCheck {
  const read = readContainedFile(root, join(root, 'package.json'), { maxBytes: MAX_MANIFEST_BYTES })
  if (read.status === 'missing' && isNewRepository(root)) {
    return { ok: true }
  }
  if (read.status !== 'ok') {
    return {
      ok: false,
      code: DETECT_CODE.missingPackageJson,
      error: 'This folder has no package.json. Open a Next.js app.'
    }
  }

  let json: unknown
  try {
    json = JSON.parse(read.text) as unknown
  } catch {
    return {
      ok: false,
      code: DETECT_CODE.invalidPackageJson,
      error: 'package.json is not valid JSON. Open a Next.js app.'
    }
  }

  if (!hasNextDependency(json)) {
    return {
      ok: false,
      code: DETECT_CODE.notNext,
      error: 'This folder is not a Next.js app. The folder must list next in package.json.'
    }
  }

  return { ok: true }
}

export function isNextProject(root: string): boolean {
  return inspectNextProject(root).ok
}
