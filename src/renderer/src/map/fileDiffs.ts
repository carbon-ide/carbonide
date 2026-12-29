import { useEffect, useRef, useState } from 'react'
import { parsePatch, type DiffFile, type DiffLine } from '../../../shared/diff'
import type { WorkspaceApi } from '../../../shared/workspace'
import { highlightLines, languageOf } from '../highlight'
import type { CodePart } from './heads'

export type DiffRow = {
  /** `gap` stands for lines between two changes that are not shown. */
  kind: DiffLine['kind'] | 'gap'
  number: number | null
  parts: CodePart[]
}

/** `rows` is empty while `text` says why there are none. `reviewId` is the review that was known when it was read. */
export type FileDiff = { rows: DiffRow[]; text: string | null; reviewId?: string }

export const LOADING_DIFF: FileDiff = { rows: [], text: 'Loading the changes.' }

/** The lines of a diff with their colors. Each side is read on its own, because together they are not valid code. */
export function diffRows(file: DiffFile): DiffRow[] {
  const language = languageOf(file.path)
  return parsePatch(file.patch ?? '').flatMap(({ lines }, hunk): DiffRow[] => {
    const side = (left: DiffLine['kind']): Map<DiffLine, CodePart[]> => {
      const own = lines.filter(({ kind }) => kind !== left)
      const colored = highlightLines(own.map(({ text }) => text).join('\n'), language)
      return new Map(own.map((line, index) => [line, colored[index] ?? []]))
    }
    const [before, after] = [side('added'), side('removed')]
    const rows = lines.map((line): DiffRow => ({
      kind: line.kind,
      number: line.new ?? line.old,
      parts: (line.kind === 'removed' ? before : after).get(line) ?? []
    }))
    return hunk > 0 ? [{ kind: 'gap', number: null, parts: [] }, ...rows] : rows
  })
}

export type WantedDiff = { path: string; runId: string; reviewId?: string }

export function diffKey({ path, runId }: WantedDiff): string {
  return `${runId}\n${path}`
}

/**
 * Reads what a run changed in each wanted file, and again for each new `version`. The last answer stays until the next
 * one is there. One file is read only once at a time.
 */
export function useFileDiffs(
  workspace: Pick<WorkspaceApi, 'diff'> | undefined,
  wanted: WantedDiff[],
  version: unknown
): ReadonlyMap<string, FileDiff> {
  const [diffs, setDiffs] = useState<ReadonlyMap<string, FileDiff>>(new Map())
  const reading = useRef(new Map<string, { again: boolean }>())
  const isAlive = useRef(true)
  useEffect(() => {
    isAlive.current = true
    return () => {
      isAlive.current = false
    }
  }, [])
  const keys = wanted.map(diffKey).join('\0')
  const latest = useRef(wanted)
  latest.current = wanted
  useEffect(() => {
    if (!workspace) {
      return
    }
    const read = async (one: WantedDiff): Promise<void> => {
      const key = diffKey(one)
      const running = reading.current.get(key)
      if (running) {
        running.again = true
        return
      }
      const state = { again: false }
      reading.current.set(key, state)
      const result = await workspace
        .diff({ runId: one.runId, scope: { type: 'run', path: one.path } })
        .catch(() => ({ ok: false as const, error: 'The changes could not be read.' }))
      reading.current.delete(key)
      if (!isAlive.current) {
        return
      }
      const file = result.ok ? result.files[0] : undefined
      const rows = file ? diffRows(file) : []
      const text = !result.ok ? result.error : rows.length > 0 ? null : (file?.note ?? 'No line changed.')
      setDiffs((current) => new Map(current).set(key, { rows, text, reviewId: one.reviewId }))
      if (state.again) {
        await read(latest.current.find((other) => diffKey(other) === key) ?? one)
      }
    }
    for (const one of latest.current) {
      void read(one)
    }
  }, [keys, version, workspace])
  return diffs
}
