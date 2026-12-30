import { parseThemeFile, type ThemeApi } from '../../../shared/themes'

export type ThemeFileState = {
  /** What the editor shows. Null until the file was read. */
  text: string | null
  path: string
  /** Why the text is not saved, or why the file cannot be read. */
  problem: string | null
  /** Another app wrote the file while this text was not saved, so the user has to choose. */
  conflict: boolean
  /** Whether closing would lose what the user wrote. */
  unsaved: boolean
}

export type EditedThemeFile = {
  state: () => ThemeFileState
  subscribe: (listener: () => void) => () => void
  /** Looks at the file again. */
  read: () => Promise<void>
  /** Shows a new text, and saves it as soon as it is a valid theme. */
  change: (text: string) => void
  takeTheirs: () => void
  keepMine: () => void
  /** The editor closes. A save that runs is finished, but what waits for its end is not saved after it. */
  discard: () => void
}

/**
 * The text of a theme file while it is edited here and maybe in another editor too. Saves go one after the other, each
 * with the text that it replaces, so nothing that another app wrote is lost.
 */
export function createEditedThemeFile(api: Pick<ThemeApi, 'read' | 'save'>, id: string): EditedThemeFile {
  /** What the file says as far as this knows. */
  let file: { text: string; path: string } | null = null
  /** What the user wrote and what is not in the file yet. */
  let draft: string | null = null
  let theirs: string | null = null
  let problem: string | null = null
  let saving = false
  let readAgain = false
  const listeners = new Set<() => void>()

  const now = (): ThemeFileState => ({
    text: draft ?? file?.text ?? null,
    path: file?.path ?? '',
    problem,
    conflict: theirs !== null,
    unsaved: draft !== null
  })
  let state = now()
  const tell = (): void => {
    state = now()
    listeners.forEach((listener) => listener())
  }

  const read = async (): Promise<void> => {
    const result = saving
      ? null
      : await api.read(id).catch(() => ({ ok: false, error: `${id}.json cannot be read.` }) as const)
    if (!result || saving) {
      // The save knows better what is in the file, and the look at it comes after that.
      readAgain = true
      return
    }
    if (!result.ok) {
      problem = result.error
    } else if (file && draft !== null && draft !== result.text) {
      // Only a file with another text than before is a change of another app.
      theirs = result.text === file.text ? null : result.text
      void save()
    } else {
      file = result
      draft = theirs = problem = null
    }
    tell()
  }

  const save = async (): Promise<void> => {
    if (saving || draft === null || theirs !== null || !file) {
      return
    }
    const sent = draft
    const parsed = parseThemeFile(sent, `${id}.json`)
    if (!parsed.ok) {
      problem = parsed.error
      tell()
      return
    }
    saving = true
    const result = await api
      .save(id, sent, file.text)
      .catch(() => ({ ok: false, error: `${id}.json could not be saved.` }) as const)
    saving = false
    problem = null
    if (result.ok) {
      file = result
      draft = draft === sent ? null : draft
    } else if ('current' in result) {
      theirs = result.current
    } else {
      problem = result.error
    }
    tell()
    if (draft !== sent) {
      void save()
    }
    if (readAgain) {
      readAgain = false
      void read()
    }
  }

  return {
    state: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    read,
    change: (text) => {
      if (text === file?.text && !saving && theirs === null) {
        draft = problem = null
      } else {
        draft = text
      }
      tell()
      void save()
    },
    takeTheirs: () => {
      if (file && theirs !== null) {
        file = { ...file, text: theirs }
        draft = theirs = problem = null
        tell()
      }
    },
    keepMine: () => {
      if (file && theirs !== null) {
        file = { ...file, text: theirs }
        theirs = null
        tell()
        void save()
      }
    },
    discard: () => {
      draft = theirs = null
    }
  }
}
