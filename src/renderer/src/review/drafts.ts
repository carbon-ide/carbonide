import { useSyncExternalStore } from 'react'
import type { EditConflict, WorkspaceApi } from '../../../shared/workspace'

/** A text that the user did not save yet. */
export type FileDraft = {
  text: string
  /** The text that the user started from. */
  before: string
  /** The hash of that text. Null when only a choice can save the draft, because the file has another text by now. */
  base: string | null
  crlf: boolean
  /** The user typed it next to the text of the agent, so it counts as a change even when it equals `before`. */
  isMerge?: boolean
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

export function isDraftChanged({ text, before, isMerge }: FileDraft): boolean {
  return isMerge === true || text !== before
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

    /**
     * Sends a save or a choice for one file. `ofDraft` says that the request is about the draft, which then ends after a
     * success. Any other draft stays.
     */
    send: async (runId: string, path: string, ofDraft: boolean, work: () => Promise<Answer>): Promise<void> => {
      const key = keyOf(runId, path)
      const { draft, isPending } = entryOf(key)
      if (isPending) {
        return
      }
      entries.set(key, { draft, isPending: true, error: null })
      changed()
      let answer: Answer
      try {
        answer = await work()
      } catch {
        answer = { ok: false, error: 'The host did not answer.' }
      }
      if (answer.ok && (ofDraft || !draft)) {
        entries.delete(key)
      } else {
        entries.set(key, { draft, isPending: false, error: answer.ok ? null : (answer.error ?? null) })
      }
      // Also after a failure, because the agent can have changed the file. The next read then shows both texts.
      version += 1
      changed()
    }
  }
}

export type FileDrafts = ReturnType<typeof createFileDrafts>

/** Sends which text of a conflict to keep. */
export function sendChoice(
  { drafts, workspace, runId }: { drafts: FileDrafts; workspace: WorkspaceApi; runId: string },
  { path, mine, hash }: EditConflict,
  keep: 'mine' | 'agent',
  ofDraft: boolean
): void {
  void drafts.send(runId, path, ofDraft, async () => {
    const answer = await workspace.resolve({ runId, path, keep, text: mine, hash })
    // The panel stays open with the new text of the agent, so it must say why the choice did not count.
    return !answer.ok && 'conflict' in answer
      ? { ok: false, error: 'The file changed again before your choice arrived. Compare both versions and choose again.' }
      : answer
  })
}

/** Reads from the drafts, and again after each change. `read` must give the same value while nothing changed. */
export function useFileDrafts<Value>(drafts: FileDrafts, read: (drafts: FileDrafts) => Value): Value {
  return useSyncExternalStore(drafts.subscribe, () => read(drafts))
}
