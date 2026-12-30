import { useCallback, type ReactElement, type ReactNode } from 'react'
import type { AgentRunSnapshot, CarbonideApi } from '../../../shared/ipc'
import { Button } from '../ui'
import { ThreadList } from './ThreadList'
import type { OpenThreads } from './useThreads'

/** The threads of the open project, in the left sidebar. */
export function ThreadsPanel({
  api,
  root,
  open,
  runs,
  notice,
  onOpen,
  children
}: {
  api: Pick<CarbonideApi, 'files'> | undefined
  /** The open project. */
  root: string | null
  /** Null also while the saved threads of the project are read. */
  open: OpenThreads | null
  runs: AgentRunSnapshot[]
  notice: (text: string) => void
  /** The user chose a thread, started one or dropped files on one, so the chat should be on screen. */
  onOpen?: () => void
  /** What comes under the threads. */
  children?: ReactNode
}): ReactElement {
  const pathOf = useCallback((file: File) => api?.files.pathFor(file) || null, [api])
  const manager = open?.manager
  if (!manager) {
    return <p className="sidebar__empty">{root ? 'Reading the threads' : 'Open a project to see its threads.'}</p>
  }
  return (
    <div className="threads-panel">
      <ThreadList
        manager={manager}
        state={open.state}
        runs={runs}
        pathOf={pathOf}
        onOpen={onOpen}
        onAttach={(id, paths) => {
          if (api) {
            void manager.attach(id, () => api.files.describe(paths))
            onOpen?.()
          }
        }}
        onCopy={(text) => {
          void navigator.clipboard.writeText(text).catch(() => notice('The thread reference could not be copied.'))
        }}
      />
      {children}
    </div>
  )
}

/** Takes back the last action on a thread. It does not depend on which panels are open. */
export function ThreadUndo({ open }: { open: OpenThreads | null }): ReactElement {
  const label = open?.state.undo
  return (
    // Always there, so a screen reader announces the text when it appears.
    <div className="thread-undo" aria-live="polite">
      {label ? (
        <>
          <span>{label}</span>
          <Button size="small" kind="secondary" onClick={() => open.manager?.undo()}>
            Undo
          </Button>
        </>
      ) : null}
    </div>
  )
}
