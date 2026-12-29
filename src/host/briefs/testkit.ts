import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { vi } from 'vitest'
import { BRIEFS_DIR, briefPath, fileInputHash, serializeBriefDoc, applyDrafts, type BriefDrafts } from './format'
import { REPOSITORY_VARIABLES } from './git'

export const GREET = 'export function greet() {\n  return "hi"\n}\n\nexport function bye() {\n  return "bye"\n}\n'

/** A small Next.js project in a new folder, with briefs for nothing yet. */
export function makeProject(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'carbonide-briefs-'))
  put(root, 'package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }))
  put(root, 'app/page.tsx', 'import { greet } from "../lib/greet"\nexport default function Page() {\n  return greet()\n}\n')
  put(root, 'lib/greet.ts', GREET)
  for (const [path, text] of Object.entries(files)) {
    put(root, path, text)
  }
  return root
}

export function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

export function git(root: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  for (const name of REPOSITORY_VARIABLES) {
    delete env[name]
  }
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.editor=true', ...args],
    { cwd: root, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }
  )
}

export function commitAll(root: string, message = 'Change'): void {
  if (!existsSync(join(root, '.git'))) {
    git(root, 'init', '-q', '-b', 'main')
  }
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', message)
}

/**
 * Puts a git first in PATH that runs a shell script before command number `turn` that fits the pattern. The test has to
 * call `vi.unstubAllEnvs` afterwards. Windows does not run the script.
 */
export function interruptGit(pattern: string, turn: number, script: string): void {
  const path = process.env.PATH ?? ''
  const real = path.split(delimiter).map((folder) => join(folder, 'git')).find((file) => existsSync(file))
  const tools = mkdtempSync(join(tmpdir(), 'carbonide-git-'))
  put(
    tools,
    'git',
    `#!/bin/sh
case "$*" in ${pattern})
  echo >> '${tools}/turns'
  if [ $(wc -l < '${tools}/turns') -eq ${turn} ]; then ${script}; fi;;
esac
exec '${real}' "$@"
`
  )
  chmodSync(join(tools, 'git'), 0o755)
  vi.stubEnv('PATH', `${tools}${delimiter}${path}`)
}

export function briefFile(path: string): string {
  return `${BRIEFS_DIR}/${briefPath({ kind: 'file', path })}`
}

/** Writes a brief file the way an agent's script would, for the code that is on disk now. */
export function writeBriefs(root: string, path: string, drafts: BriefDrafts): void {
  const applied = applyDrafts(
    null,
    { kind: 'file', path },
    fileInputHash(readFileSync(join(root, path))),
    drafts
  )
  if (!applied.ok) {
    throw new Error(applied.errors.join(' '))
  }
  put(root, briefFile(path), serializeBriefDoc(applied.doc))
}

export const GREET_DRAFTS: BriefDrafts = {
  brief: { line: 'Greeting helpers' },
  symbols: { greet: { line: 'Says hi' }, bye: { line: 'Says bye' } }
}

/** The heap in use after a garbage collection, in bytes. */
export function heapUsed(): number {
  setFlagsFromString('--expose-gc')
  runInNewContext('gc')()
  return process.memoryUsage().heapUsed
}

export async function waitFor(check: () => boolean, what = 'the briefs', timeoutMs = 15_000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${what}.`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
