import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AgentRunSnapshot } from '../shared/agent-runs'
import { createAgentRunHost, type AgentRunHost } from './agent-runs'
import { commitAll } from './agent-runs.fixtures'

export type Files = Record<string, string | Buffer>

export function writeFiles(root: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

export function newProject(files: Files, options: { git?: boolean } = {}): string {
  const project = mkdtempSync(join(tmpdir(), 'carbonide-accept-'))
  writeFiles(project, { 'package.json': '{}\n', ...files })
  if (options.git) {
    commitAll(project)
  }
  return project
}

export function newRunsDir(): string {
  return mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
}

/** Every file below a folder by its path, with binary content as latin1. */
export function readTree(root: string, current = ''): Record<string, string> {
  const tree: Record<string, string> = {}
  for (const name of readdirSync(join(root, current))) {
    const path = current ? `${current}/${name}` : name
    if (name === '.git') {
      continue
    }
    if (lstatSync(join(root, path)).isDirectory()) {
      Object.assign(tree, readTree(root, path))
    } else {
      tree[path] = readFileSync(join(root, path), 'latin1')
    }
  }
  return tree
}

export type StartedRun = { host: AgentRunHost; id: string; cwd: string; runsDir: string }

export function startRun(project: string, runsDir = newRunsDir(), host = createAgentRunHost({ runsDir })): StartedRun {
  const started = host.start(project)
  if (!started.ok) {
    throw new Error(started.error)
  }
  return { host, id: started.run.id, cwd: started.run.cwd, runsDir }
}

export function stopRun(run: StartedRun): AgentRunSnapshot {
  const stopped = run.host.stop(run.id)
  if (!stopped.ok) {
    throw new Error(stopped.error)
  }
  return stopped.run
}

/** The kept versions of one file, or of every file. */
export function backupsOf(run: { runsDir: string; id: string }, path?: string): string[] {
  let tree: Record<string, string>
  try {
    tree = readTree(join(run.runsDir, 'backups', run.id))
  } catch {
    return []
  }
  return Object.entries(tree)
    .filter(([file]) => path === undefined || file.replace(/^\d+\//, '') === path)
    .map(([, content]) => content)
}
