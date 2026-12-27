import { useSyncExternalStore } from 'react'

/** A text that the user did not save yet. */
export type FileDraft = {
  text: string
  /** The text that the user started from. */
  before: string
  /** The hash of that text. */
  base: string
  crlf: boolean
}

type Answer = { ok: true } | { ok: false; error?: string }

function keyOf(runId: string | null, path: string): string {
  return JSON.stringify([runId, path])
}

/**
 * The texts that are not saved, by run and file, and the files with a save or a choice that the host did not answer yet.
 * It outlives the views, so a file that is closed and opened again is in the same state.
 */
export function createFileDrafts() {
  const drafts = new Map<string, FileDraft>()
  const pending = new Set<string>()
  const listeners = new Set<() => void>()
  let version = 0
  const changed = (): void => {
    for (const listener of [...listeners]) {
      listener()
    }
  }
  const filesOf = (runId: string, isChanged: boolean): string[] =>
    [...drafts].flatMap(([key, { text, before }]) => {
      const [draftRun, path] = JSON.parse(key) as [string | null, string]
      return draftRun === runId && (text !== before) === isChanged ? [path] : []
    })
  const remove = (runId: string | null, paths: string[]): void => {
    for (const path of paths) {
      drafts.delete(keyOf(runId, path))
    }
  }

  return {
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /** Changes when a request or going back can have changed the files on disk. */
    version: (): number => version,
    get: (runId: string | null, path: string): FileDraft | null => drafts.get(keyOf(runId, path)) ?? null,
    set: (runId: string | null, path: string, draft: FileDraft): void => {
      drafts.set(keyOf(runId, path), draft)
      changed()
    },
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

    /** While this is true, no view may change the text of the file. */
    isPending: (runId: string | null, path: string): boolean => pending.has(keyOf(runId, path)),
    /**
     * Sends a save or a choice for one file, and gives back why it failed. `ofDraft` says that the request is about the
     * draft, which is then removed after a success. Any other draft stays.
     */
    send: async (runId: string, path: string, ofDraft: boolean, work: () => Promise<Answer>): Promise<string | null> => {
      const key = keyOf(runId, path)
      if (pending.has(key)) {
        return null
      }
      pending.add(key)
      changed()
      let answer: Answer
      try {
        answer = await work()
      } catch {
        answer = { ok: false, error: 'The host did not answer.' }
      }
      if (answer.ok && ofDraft) {
        drafts.delete(key)
      }
      pending.delete(key)
      // Also after a failure, because the agent can have changed the file. The next read then shows both texts.
      version += 1
      changed()
      return answer.ok ? null : (answer.error ?? null)
    }
  }
}

export type FileDrafts = ReturnType<typeof createFileDrafts>

/** Reads from the drafts, and again after each change. `read` must give the same value while nothing changed. */
export function useFileDrafts<Value>(drafts: FileDrafts, read: (drafts: FileDrafts) => Value): Value {
  return useSyncExternalStore(drafts.subscribe, () => read(drafts))
}
