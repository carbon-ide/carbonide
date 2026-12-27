import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import {
  NEEDED_SKILL_FILES,
  SKILLS_CHECK_FAILED,
  approvalsOf,
  type SkillsApi,
  type SkillsCheck,
  type SkillsRefusal,
  type SkillsResult
} from '../../shared/skills'

export type SkillsDialogKind = 'offer' | 'remove'

export type Skills = {
  state: SkillsCheck | null
  /** The question on screen, with the files as they were when it was asked. */
  asking: { kind: SkillsDialogKind; state: SkillsCheck } | null
  /** The Add or Remove that the host has not answered yet, and the project it is for. */
  running: { kind: SkillsDialogKind; root: string } | null
  /** Looks at the files again, because git or an agent can have changed them. */
  refresh: () => void
  ask: (kind: SkillsDialogKind) => void
  /**
   * Whether an agent will have the files that it needs to write briefs. If not, it offers to add them, or shows why that
   * would not help.
   */
  ensure: () => Promise<boolean>
  confirm: () => void
  cancel: () => void
}

const PASTE_HINT = 'Choose "Add brief skills" in the command palette to see the text to paste.'

/**
 * The brief skills of the project whose map is showing. `root` is null until then. `currentProject` is the project in
 * the window also before its map shows, and changes as soon as another one opens, before React renders it. `report`
 * writes to the console. `fail` shows an error, or clears it with null, and is told when the error is a git error that
 * a check found. `clearGitCheckError` clears only such an error, and leaves any other one on screen.
 */
export function useSkills(
  api: SkillsApi | undefined,
  root: string | null,
  currentProject: RefObject<string | null>,
  report: (line: string) => void,
  fail: (error: string | null, fromGitCheck?: boolean) => void,
  clearGitCheckError: () => void
): Skills {
  const [state, setState] = useState<SkillsCheck | null>(null)
  const [asking, setAsking] = useState<Skills['asking']>(null)
  const [running, setRunning] = useState<Skills['running']>(null)
  /** The same as `running`, for answers that come after a later render. */
  const currentRun = useRef<Skills['running']>(null)
  const shownRoot = useRef<string | null>(null)
  /** How many Adds and Removes were answered for each project. A check that was sent before the last one is too old. */
  const answeredRuns = useRef(new Map<string, number>())

  /**
   * Null when no project is showing, or when the answer came after the user left it. The host can close the project
   * before the window shows the next one, and that is no error either. Also null when an Add or Remove was answered
   * since the check was sent, because the check can have read the files before that. A new one is sent then.
   */
  const check = useCallback(async (): Promise<SkillsCheck | SkillsRefusal | null> => {
    if (!api || !root) {
      return null
    }
    const runsBefore = answeredRuns.current.get(root)
    const next = await api.check(root).catch((): SkillsRefusal => ({ error: SKILLS_CHECK_FAILED }))
    if (!next || shownRoot.current !== root || answeredRuns.current.get(root) !== runsBefore) {
      return null
    }
    if (!('error' in next)) {
      setState(next)
      if (!next.gitError) {
        // Git works again, and the command whose check failed may no longer be in the palette. An error that Add or
        // Remove returned stays, because it says that the command was refused.
        clearGitCheckError()
      }
    }
    return next
  }, [api, clearGitCheckError, root])

  useEffect(() => {
    shownRoot.current = root
    void check().then((next) => {
      // The user did not ask for this check, so a refusal is not shown.
      if (!next || 'error' in next) {
        return
      }
      if (next.ask) {
        setAsking({ kind: 'offer', state: next })
        return
      }
      // With nothing to offer or paste, no command shows the reasons.
      if (next.removals.length > 0 || (next.offer === 'none' && !next.paste)) {
        for (const notice of next.notices) {
          report(notice)
        }
      }
    })
    return () => {
      shownRoot.current = null
      setState(null)
      setAsking(null)
    }
  }, [check, report, root])

  const refresh = useCallback(() => void check(), [check])

  /** The files as they are now, for something that the user chose. Null when that cannot go on, and then it said why. */
  const checkForUser = async (): Promise<SkillsCheck | null> => {
    // Cleared now and not when the check is answered, because another error can arrive until then.
    fail(null)
    const runsBefore = root ? answeredRuns.current.get(root) : undefined
    const next = await check()
    if (!next) {
      if (root && shownRoot.current === root && answeredRuns.current.get(root) !== runsBefore) {
        report('Another change to the brief skills ended in the meantime. Choose the command again.')
      }
      return null
    }
    if ('error' in next) {
      fail(next.error)
      report(next.error)
      return null
    }
    if (next.gitError) {
      fail(next.gitError, true)
      report(next.gitError)
      return null
    }
    if (currentRun.current?.root === root) {
      // The user said yes to a question that was still open while this check ran.
      report('The brief skills are being changed. Choose the command again when that is done.')
      return null
    }
    return next
  }

  const ask = (kind: SkillsDialogKind): void => {
    void checkForUser().then((next) => {
      if (!next) {
        return
      }
      const nothing = kind === 'remove' ? next.removals.length === 0 : next.offer === 'none' && !next.paste
      if (nothing) {
        report('The brief skills changed in the meantime, so there is nothing to do.')
      } else {
        setAsking({ kind, state: next })
      }
    })
  }

  const ensure = async (): Promise<boolean> => {
    const next = await checkForUser()
    if (!next) {
      return false
    }
    if (next.askRefusal) {
      fail(next.askRefusal)
      report(next.askRefusal)
      return false
    }
    if (next.changes.some(({ path, action }) => action === 'create' && NEEDED_SKILL_FILES.includes(path))) {
      setAsking({ kind: 'offer', state: next })
      return false
    }
    return true
  }

  const confirm = (): void => {
    setAsking(null)
    if (!api || !root || !asking || (asking.kind === 'offer' && asking.state.changes.length === 0)) {
      return
    }
    const { kind, state: seen } = asking
    const run = { kind, root }
    currentRun.current = run
    setRunning(run)
    const work: Promise<SkillsResult> =
      kind === 'remove'
        ? api.remove(seen.root, seen.folder, approvalsOf(seen.removals))
        : api.add(seen.root, seen.folder, approvalsOf(seen.changes))
    void work
      .catch((): SkillsResult => ({ ok: false, changed: [], error: 'The host did not answer.' }))
      .then((result) => {
        answeredRuns.current.set(root, (answeredRuns.current.get(root) ?? 0) + 1)
        // A late answer about the project that was open before must not end the run of this one.
        if (currentRun.current === run) {
          currentRun.current = null
          setRunning(null)
        }
        // Once another project is open, or none, the result is only a line with its project.
        const stillOpen = currentProject.current === root
        const prefix = stillOpen ? '' : `${root}: `
        if (result.ok) {
          report(`${prefix}${kind === 'remove' ? 'Removed' : 'Added'} ${result.changed.join(', ') || 'nothing'}`)
        } else {
          if (stillOpen) {
            fail(result.error)
          }
          report(`${prefix}${result.error}`)
        }
        if (kind === 'offer' && seen.paste) {
          // The command acts on the project in the window, so it is no help for another one, or when none is open.
          const hint = stillOpen ? ` ${PASTE_HINT}` : ''
          report(`${prefix}AGENTS.md was left alone, because ${seen.paste.reason}.${hint}`)
        }
        if (stillOpen) {
          void check()
        }
      })
  }

  const cancel = (): void => {
    setAsking(null)
    if (asking?.kind === 'offer' && asking.state.offer !== 'none') {
      api?.notNow(asking.state.folder, asking.state.version).catch(() => {
        report('Your answer could not be saved, so Carbonide will ask again.')
      })
    }
  }

  return { state, asking, running, refresh, ask, ensure, confirm, cancel }
}
