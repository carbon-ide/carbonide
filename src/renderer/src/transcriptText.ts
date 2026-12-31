import { mediaKind } from '../../shared/chat'
import type { ChatItem } from './chatState'
import { isActivity, matches } from './chatView'

/** `math` is LaTeX without its delimiters. `text` always has them. */
export type TextPart = { text: string; path?: string; math?: { tex: string; display: boolean } }

/**
 * Next.js paths hold `[slug]`, `[[...slug]]`, and `(group)`, so a label and a target can have brackets of their own. A
 * bracket pair in a label that is itself a link is left to match alone, such as an image inside a link.
 */
const LINK =
  /!?\[(?:[^[\]\n]|\[(?:[^[\]\n]|\[[^[\]\n]*\])*\](?!\())*\]\(((?:[^()\n]|\([^()\n]*\))+)\)|`([^`\n]+)`|(?<=^|\s)(\/[\w@.+/-]+\.\w{1,8}(?::\d+)*)/g
const FILE_NAME =
  /\.(?:[cm]?[jt]sx?|json|mdx?|css|scss|html?|ya?ml|toml|txt|csv|zip|pdf|py|rb|go|rs|java|sh|sql|png|jpe?g|gif|webp|svg|avif|mp4|webm|mov)$/i

/**
 * The file that a link or a name in the text leads to, or null when it leads anywhere else. Only a link and a file URL
 * have escapes.
 */
function linkedPath(target: string, isLink: boolean): string | null {
  let path = target.trim().replace(/^<|>$/g, '').replace(/\s+"[^"]*"$/, '')
  const isFileUrl = /^file:\/\//i.test(path)
  if (isFileUrl) {
    // A file URL has a slash before the drive letter, but a Windows path does not.
    path = path.slice('file://'.length).replace(/^\/([a-z])(?::|%3a)(?=[\\/])/i, '$1:')
  } else if (path.startsWith('#') || path.startsWith('//') || (/^[a-z][\w+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path) && !/^[^:]+:\d+/.test(path))) {
    return null
  }
  if (!isLink && !isFileUrl) {
    // A plain name has no fragment, so a `#` is part of it.
    return path.replace(/(?::\d+)+$/, '') || null
  }
  path = path.replace(/#.*$/, '').replace(/(?::\d+)+$/, '')
  try {
    // The fragment is gone by now, so an escaped `#` or `?` is part of the name.
    path = decodeURIComponent(path)
  } catch {
    // A percent sign can be part of the name.
  }
  return path || null
}

/**
 * Code comes first, because a shell script is full of dollar signs. One dollar sign only counts next to the formula, and
 * not before a letter or digit, so prices stay text. A longer formula is data and not text to read.
 */
const MATH =
  /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]+`|\$\$([^$]{1,2000})\$\$|\\\[([\s\S]{1,2000}?)\\\]|\\\(([\s\S]{1,2000}?)\\\)|(?<![\w\\$])\$(?![\s$])([^$\n]{0,1999}[^\s$\\])\$(?![\w$])/g

type PlacedMath = { index: number; text: string; math: { tex: string; display: boolean } }

function mathIn(text: string): PlacedMath[] {
  return [...text.matchAll(MATH)].flatMap((match) => {
    const display = match[2] ?? match[3]
    const tex = display ?? match[4] ?? match[5]
    return tex?.trim() ? [{ index: match.index, text: match[0], math: { tex, display: display !== undefined } }] : []
  })
}

/** Finds the files that a message names, and its formulas. The parts joined together are always exactly the message. */
export function textParts(text: string): TextPart[] {
  const parts: TextPart[] = []
  let end = 0
  const formulas = mathIn(text)
  let nextFormula = 0
  const addFormulas = (before: number): void => {
    for (let formula = formulas[nextFormula]; formula && formula.index < before; formula = formulas[nextFormula]) {
      nextFormula += 1
      // A formula in the label of a link is already a part of that link.
      if (formula.index >= end) {
        if (formula.index > end) {
          parts.push({ text: text.slice(end, formula.index) })
        }
        parts.push({ text: formula.text, math: formula.math })
        end = formula.index + formula.text.length
      }
    }
  }
  for (const match of text.matchAll(LINK)) {
    const [whole, target, code, bare] = match
    const named = code && !/\s/.test(code) && FILE_NAME.test(code.replace(/(?::\d+)+$/, '')) ? code : bare
    const path = target ? linkedPath(target, true) : named ? linkedPath(named, false) : null
    if (!path) {
      continue
    }
    addFormulas(match.index)
    if (match.index < end) {
      // It is a part of a formula.
      continue
    }
    if (match.index > end) {
      parts.push({ text: text.slice(end, match.index) })
    }
    parts.push({ text: whole, path })
    end = match.index + whole.length
  }
  addFormulas(text.length)
  return end < text.length ? [...parts, { text: text.slice(end) }] : parts
}

/** The images and videos on this computer that a reply shows with Markdown. */
export function shownMedia(text: string): string[] {
  const paths = textParts(text).flatMap((part) => (part.path && part.text.startsWith('![') ? [part.path] : []))
  return [...new Set(paths)].filter((path) => mediaKind(path) !== null)
}

/** `item` is an index. A match in a call or a subagent is about all of it, so it has no length. */
export type FindMatch = { item: number; start: number; length: number }

export function findMatches(items: ChatItem[], query: string): FindMatch[] {
  const wanted = query.trim()
  if (!wanted) {
    return []
  }
  const pattern = new RegExp(wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  return items.flatMap((entry, item) => {
    // An image or video never matches.
    if (isActivity(entry) || entry.kind === 'media') {
      return matches(entry, query) ? [{ item, start: 0, length: 0 }] : []
    }
    return [...entry.text.matchAll(pattern)].map((match) => ({ item, start: match.index, length: match[0].length }))
  })
}
