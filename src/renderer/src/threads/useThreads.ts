import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { PermissionMode } from '../../../shared/adapters'
import type { ChatApi, LeftOutSkill } from '../../../shared/chat'
import { matchesFolder, type FolderIdentity } from '../../../shared/folder'
import type { ChatPreferences, ThreadsApi } from '../../../shared/threads'
import { createThreadManager, type ThreadManager, type ThreadsState } from './manager'

/** A project that is no longer open, for example because its folder is missing. */
export type LostProject = {
  /** Why it could not be opened again. */
  error: string | null
  retry: () => void
}

export type OpenThreads =
  | { manager: ThreadManager; state: ThreadsState; lost: null }
  /** The threads as they were when the project closed. They can only be read. */
  | { manager: null; state: ThreadsState; lost: LostProject }

export type ThreadsOptions = {
  /** The mode that a new thread of the project starts in. */
  defaultMode?: PermissionMode
  /** The chat is closed, so a result that arrives is not read yet. */
  hidden?: boolean
  /** The folder that was opened. Another one at the same path gets its own threads. */
  folder?: FolderIdentity | null
  /** Whether agents start child threads in the project without asking, and how to remember that. */
  delegates?: { allowed: boolean; allow: () => void }
  /** Opens a project again. Resolves with the reason when it cannot. */
  reopen?: (root: string) => Promise<string | null>
  /** Gets the skills that the host left out, each time the catalog of the project is read. */
  onLeftOut?: (root: string, skills: LeftOutSkill[]) => void
}

const noSubscription = () => () => undefined
const noState = (): null => null

/**
 * The threads of the open project. Null while its saved threads are read, or while no project was open yet. A project
 * that closes keeps its threads on screen, because its folder can come back.
 */
export function useThreads(
  api: { chat: ChatApi; threads: ThreadsApi } | undefined,
  root: string | null,
  preferences: ChatPreferences,
  notice: (text: string) => void,
  { defaultMode = 'supervised', hidden = false, folder = null, delegates, reopen, onLeftOut }: ThreadsOptions = {}
): OpenThreads | null {
  const [manager, setManager] = useState<ThreadManager | null>(null)
  /** Counts how often the host forgot the chats. The same path can lead to another folder, so `root` does not show it. */
  const [released, setReleased] = useState(0)
  const [knownFolder, setKnownFolder] = useState({ root, folder })
  /** Counts how often another folder was found at the same path. */
  const [replaced, setReplaced] = useState(0)
  const [left, setLeft] = useState<{ root: string; state: ThreadsState } | null>(null)
  const [reopenError, setReopenError] = useState<string | null>(null)
  const reopening = useRef(false)
  /** The threads of the manager that was disposed last. */
  const last = useRef<typeof left>(null)
  const latest = useRef({ preferences, notice, hidden, folder, defaultMode, delegates, onLeftOut })
  latest.current = { preferences, notice, hidden, folder, defaultMode, delegates, onLeftOut }
  if (folder && root !== null && (root !== knownFolder.root || !matchesFolder(folder, knownFolder.folder))) {
    setKnownFolder({ root, folder })
    if (knownFolder.folder && root === knownFolder.root) {
      // The host does not know a thread without a message, so it cannot say that this one ended.
      setReplaced((count) => count + 1)
    }
  }

  useEffect(() => {
    setReopenError(null)
    if (!api || !root) {
      setLeft(last.current)
      return
    }
    setLeft(null)
    const next = createThreadManager({
      root,
      folder: () => latest.current.folder,
      defaultMode: () => latest.current.defaultMode,
      delegatesAllowed: () => latest.current.delegates?.allowed === true,
      allowDelegates: () => latest.current.delegates?.allow(),
      chat: api.chat,
      store: api.threads,
      onLimit: () => latest.current.preferences.onLimit,
      hasTitleModel: () => {
        const { endpoint, model } = latest.current.preferences.titles
        return Boolean(endpoint.trim() && model.trim())
      },
      notice: (text) => latest.current.notice(text),
      // The saved threads can be there before the effect below runs for this manager.
      hidden: latest.current.hidden,
      onLeftOut: (from, skills) => latest.current.onLeftOut?.(from, skills),
      onReleased: () => setReleased((count) => count + 1)
    })
    setManager(next)
    window.addEventListener('pagehide', next.flush)
    return () => {
      window.removeEventListener('pagehide', next.flush)
      next.dispose()
      const state = next.getState()
      // Only the pane of the open thread offers Retry, so nothing may take its place any more.
      last.current = state.ready ? { root, state: { ...state, wide: false } } : null
      setManager(null)
    }
  }, [api, root, released, replaced])

  // Also while the saved threads are read, because the chat can be closed or opened before they are there.
  // Panels are saved for each project, so `hidden` can already be that of the next one while this manager is still here.
  useLayoutEffect(() => {
    if (manager?.root === root) {
      manager?.setHidden(hidden)
    }
  }, [manager, root, hidden])

  const retry = useCallback(() => {
    if (!reopen || !left || reopening.current) {
      return
    }
    reopening.current = true
    void reopen(left.root)
      .then(setReopenError, () => setReopenError('The project could not be opened.'))
      .finally(() => {
        reopening.current = false
      })
  }, [left, reopen])

  const state = useSyncExternalStore<ThreadsState | null>(
    manager?.subscribe ?? noSubscription,
    manager?.getState ?? noState
  )
  if (manager) {
    return state?.ready ? { manager, state, lost: null } : null
  }
  return left && root === null ? { manager: null, state: left.state, lost: { error: reopenError, retry } } : null
}
