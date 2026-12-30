/** The messages about the search for text in the files of the open project. */

/** Longer than anything that a line of code has to be found by. */
export const MAX_SEARCH_TEXT = 1000
/** The most lines that one search returns. */
export const MAX_SEARCH_LINES = 1000

export type SearchRequest = {
  root: string
  /** Found as it is written. It is no pattern. */
  text: string
  matchCase: boolean
  wholeWord: boolean
}

export type SearchLine = {
  /** From 1. */
  line: number
  /** The part of the line around the first match, without the space in front of the line. */
  text: string
  /** The start of the line, apart from that space, is not in `text`. */
  cut: boolean
  /** Where the matches are in `text`, each as its start and its end. */
  marks: Array<[number, number]>
}

export type SearchFile = {
  /** Relative to the project, with slashes. */
  path: string
  lines: SearchLine[]
}

export type SearchResult =
  | {
      ok: true
      files: SearchFile[]
      /** There are more lines than `MAX_SEARCH_LINES`. */
      more: boolean
      /** How many files were left out because they are too large. */
      tooLarge: number
    }
  /** Another search took its place, or nobody waits for it any more. */
  | { ok: false; canceled: true }
  | { ok: false; canceled: false; error: string }

export type SearchApi = {
  /** Searches the open project, and cancels the search before it. */
  find: (request: SearchRequest) => Promise<SearchResult>
  cancel: () => Promise<void>
}

export type SearchHostRequest = ({ type: 'search.find' } & SearchRequest) | { type: 'search.cancel' }

export function isSearchRequest(value: unknown): value is SearchRequest {
  const { root, text, matchCase, wholeWord } = (value && typeof value === 'object' ? value : {}) as Partial<SearchRequest>
  return (
    typeof root === 'string' &&
    root.length > 0 &&
    typeof text === 'string' &&
    text.length > 0 &&
    text.length <= MAX_SEARCH_TEXT &&
    // A result is one line, so a text with a line break has none.
    !/[\r\n]/.test(text) &&
    typeof matchCase === 'boolean' &&
    typeof wholeWord === 'boolean'
  )
}
