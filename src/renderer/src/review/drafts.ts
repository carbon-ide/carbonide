import { useSyncExternalStore } from 'react'
import type { EditConflict, WorkspaceApi } from '../../../shared/workspace'

/** A text that the user did not save yet. */
export type FileDraft = {
  text: string
  /**
   * The text that the user started from. Null once they typed next to the text of the agent, because the draft is then a
   * change even when it equals the text from the start.
   */
  before: string | null
  /** The hash of the text that the user started from. */
  base: string
  crlf: boolean
}

/** Everything about one file that is not on disk yet. */
export type FileEntry = {
  draft: FileDraft | null
  /** The host did not answer a save or a choice yet. Until then, no view may change or drop the draft. */
  isPending: boolean
  /** Why the last request failed. It stays until the next request starts or the draft ends. */
  error: string | null
}

type Answer = { ok: true } | { ok: false; error?: string }

const NO_ENTRY: FileEntry = { draft: null, isPending: false, error: null }

function keyOf(runId: string | null, path: string): string {
  return JSON.stringify([runId, path])
}

export function isDraftChanged({ text, before }: FileDraft): boolean {
  return text !== before
}

/** Sends a request, and also gives an answer when the host is gone. */
async function answerOf(work: () => Promise<Answer>): Promise<Answer> {
  try {
    return await work()
  } catch {
    return { ok: false, error: 'The host did not answer.' }
  }
}

/** Sends which text of a conflict to keep. */
export function sendChoice(
  workspace: WorkspaceApi,
  runId: string,
  { path, mine, hash }: EditConflict,
  keep: 'mine' | 'agent'
): Promise<Answer> {
  return answerOf(async () => {
    const answer = await workspace.resolve({ runId, path, keep, text: mine, hash })
    // The panel stays open with the new text of the agent, so it must say why the choice did not count.
    return !answer.ok && 'conflict' in answer
      ? { ok: false, error: 'The file changed again before your choice arrived. Compare both versions and choose again.' }
      : answer
  })
}

/**
 * One entry for each run and file, and the only place for its draft, its request and its error. It outlives the views,
 * so a file that is closed and opened again is in the same state.
 */
export function createFileDrafts() {
  const entries = new Map<string, FileEntry>()
  const listeners = new Set<() => void>()
  let version = 0
  const changed = (): void => {
    for (const listener of [...listeners]) {
      listener()
    }
  }
  const entryOf = (key: string): FileEntry => entries.get(key) ?? NO_ENTRY
  const filesOf = (runId: string, isChanged: boolean): string[] =>
    [...entries].flatMap(([key, { draft }]) => {
      const [draftRun, path] = JSON.parse(key) as [string | null, string]
      return draft && draftRun === runId && isDraftChanged(draft) === isChanged ? [path] : []
    })
  const remove = (runId: string | null, paths: string[]): void => {
    for (const path of paths) {
      const key = keyOf(runId, path)
      if (!entryOf(key).isPending) {
        entries.delete(key)
      }
    }
  }

  return {
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /** Changes when a request or going back can have changed the files on disk. */
    version: (): number => version,
    /** The same object while nothing changed. */
    entry: (runId: string | null, path: string): FileEntry => entryOf(keyOf(runId, path)),
    set: (runId: string | null, path: string, draft: FileDraft): void => {
      const key = keyOf(runId, path)
      const entry = entryOf(key)
      if (!entry.isPending) {
        entries.set(key, { ...entry, draft })
        changed()
      }
    },
    /** Ends the drafts, except one with a request on its way. */
    drop: (runId: string | null, paths: string[]): void => {
      remove(runId, paths)
      changed()
    },
    /** The files of a run whose text in the editor is not saved yet. */
    unsaved: (runId: string): string[] => filesOf(runId, true),
    /** The files of a run were put back, so a draft without a change must not keep the text from before that. */
    filesPutBack: (runId: string): void => {
      remove(runId, filesOf(runId, false))
      version += 1
      changed()
    },

    /** Sends a save or a choice for the draft of one file. The draft ends after a success. */
    send: async (runId: string, path: string, work: () => Promise<Answer>): Promise<void> => {
      const key = keyOf(runId, path)
      const { draft, isPending } = entryOf(key)
      if (isPending) {
        return
      }
      entries.set(key, { draft, isPending: true, error: null })
      changed()
      const answer = await answerOf(work)
      if (answer.ok) {
        entries.delete(key)
      } else {
        entries.set(key, { draft, isPending: false, error: answer.error ?? null })
      }
      // Also after a failure, because the agent can have changed the file. The next read then shows both texts.
      version += 1
      changed()
    }
  }
}

export type FileDrafts = ReturnType<typeof createFileDrafts>

/** Reads from the drafts, and again after each change. `read` must give the same value while nothing changed. */
export function useFileDrafts<Value>(drafts: FileDrafts, read: (drafts: FileDrafts) => Value): Value {
  return useSyncExternalStore(drafts.subscribe, () => read(drafts))
}
