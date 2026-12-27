import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentRunHost, type RunWorkspace } from './agent-runs'
import { createCheckpoints } from './checkpoints'

/** A run of a project with checkpoints, without a chat and an agent around it. */
export function openCheckpoints(project: string) {
  const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-checkpoint-runs-'))
  const host = createAgentRunHost({ runsDir })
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
  return { host, runsDir, id, cwd, workspace, checkpoints: createCheckpoints() }
}

/** File permissions stop neither an administrator nor Windows from writing into a folder. */
export const ignoresFolderPermissions = process.platform === 'win32' || process.getuid?.() === 0
