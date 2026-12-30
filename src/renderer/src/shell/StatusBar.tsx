import type { ReactElement } from 'react'
import { Status, type StatusKind } from '../ui'
import { BranchIcon } from '../ui/icons/Icon'

function counted(count: number, one: string, many: string): string {
  return count === 1 ? `1 ${one}` : `${count} ${many}`
}

export function StatusBar({
  project,
  branch,
  waiting,
  changes,
  work,
  agent,
  heartbeat
}: {
  /** The name of the open project. */
  project: string | null
  branch: string | null
  /** How many threads need an answer. */
  waiting: number
  /** How many files wait for a review. */
  changes: number
  /** What the app does now, or that something went wrong. */
  work: { kind: StatusKind; text: string } | null
  /** The agent that takes the next message. Null while none is ready. */
  agent: string | null
  /** The count of the last heartbeat of the host. Null before the first one. */
  heartbeat: number | null
}): ReactElement {
  // A thread that waits holds up its agent, so it comes first.
  const attention =
    waiting > 0
      ? counted(waiting, 'thread needs your answer', 'threads need your answer')
      : changes > 0
        ? counted(changes, 'change to review', 'changes to review')
        : null
  const connection =
    heartbeat === null ? 'Host starting' : agent ? `${agent} connected` : project === null ? null : 'No agent connected'
  return (
    <footer className="status-bar">
      <div className="status-bar__side">
        {project === null ? <span>No project open</span> : null}
        {branch ? (
          <span className="status-bar__branch" title={`Branch ${branch}`}>
            <BranchIcon size={16} />
            <span className="ui-visually-hidden">Branch </span>
            <span className="status-bar__name">{branch}</span>
          </span>
        ) : null}
        <span className="status-bar__attention" role="status" aria-label="Waiting for you">
          {attention}
        </span>
      </div>
      <div className="status-bar__side">
        {work ? <Status kind={work.kind}>{work.text}</Status> : null}
        <span title={heartbeat === null ? undefined : `Host ${heartbeat}`}>{connection ?? 'Ready'}</span>
      </div>
    </footer>
  )
}
