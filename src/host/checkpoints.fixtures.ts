import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DiffScope } from '../shared/workspace'
import { createAgentRunHost, type RunWorkspace } from './agent-runs'
import { git } from './agent-runs.fixtures'
import { createCheckpoints } from './checkpoints'
import { readDiff } from './run-diffs'

/** A run of a project with checkpoints, without a chat and an agent around it. */
export function openCheckpoints(project: string) {
  const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-checkpoint-runs-'))
  const checkpoints = createCheckpoints()
  const host = createAgentRunHost({ runsDir, checkpoints })
  const started = host.start(project)
  if (!started.ok) {
    throw new Error(started.error)
  }
  const { id, cwd } = started.run
  const workspace = (): RunWorkspace => {
    const run = host.workspace(id)
    if (!run) {
      throw new Error('The run is gone.')
    }
    return run
  }
  return { host, runsDir, id, cwd, workspace, checkpoints }
}

/** The kind and the path of each change in one comparison. */
export function changesIn({ workspace, checkpoints }: ReturnType<typeof openCheckpoints>, scope: DiffScope): string[] {
  const diff = readDiff(workspace(), checkpoints, scope)
  return diff.ok ? diff.files.map(({ path, status }) => `${status} ${path}`) : [diff.error]
}

export function commitFiles(project: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(project, path, '..'), { recursive: true })
    writeFileSync(join(project, path), text)
  }
  git(project, ['add', '.'])
  git(project, ['commit', '--quiet', '-m', 'files'])
}

/** File permissions stop neither an administrator nor Windows from writing into a folder. */
export const ignoresFolderPermissions = process.platform === 'win32' || process.getuid?.() === 0
