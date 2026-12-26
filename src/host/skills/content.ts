import initializeSkill from '../../../.carbon/skills/initialize/SKILL.md?raw'
import briefsScript from '../../../.carbon/skills/update/scripts/briefs.mjs?raw'
import updateSkill from '../../../.carbon/skills/update/SKILL.md?raw'
import { SKILL_PATHS } from '../../shared/skills'

export const AGENTS_FILE = 'AGENTS.md'
export const RULE_FILE = SKILL_PATHS.rule
export const UPDATE_SKILL = SKILL_PATHS.update
const INITIALIZE_SKILL = SKILL_PATHS.initialize
const SCRIPT_FILE = SKILL_PATHS.script

/** Raise the version in both SKILL.md files when any text below changes. A test fails until that is done. */
export const SKILLS_VERSION = skillVersion(updateSkill)

/** Always with plain line endings and only ASCII, so it fits into a file with any encoding that extends ASCII. */
export const POINTER_BLOCK = `<!-- carbonide:briefs:start v${SKILLS_VERSION} -->
## Carbonide briefs

This project keeps briefs, one-line descriptions of its code, in \`.carbon/briefs\`. Keeping them up to date is part of every task that changes code, also when the request does not mention them.

- Before your final reply, if you changed code files, MDX files or stylesheets: read \`${UPDATE_SKILL}\` and follow the \`update\` skill for the files you changed.
- To fill briefs for the first time, and when briefs are missing or out of date, including after a git pull, merge or similar update: read \`${INITIALIZE_SKILL}\` and follow the \`initialize\` skill.

Both paths start at the project root, the folder that holds \`.carbon\`.
<!-- carbonide:briefs:end -->`

export type OwnedFile = {
  path: string
  text: string
  /** The version of a copy in the project, or null for a file that carries none. */
  versionOf: ((text: string) => number) | null
}

/**
 * The files that belong to Carbonide, in the order they are written. The script comes before the skill that carries
 * its version, and the pointers come last, so a failed write never leaves a pointer to a skill that is not there.
 */
export const OWNED_FILES: readonly OwnedFile[] = [
  { path: SCRIPT_FILE, text: plainEndings(briefsScript), versionOf: null },
  { path: UPDATE_SKILL, text: plainEndings(updateSkill), versionOf: skillVersion },
  { path: INITIALIZE_SKILL, text: plainEndings(initializeSkill), versionOf: skillVersion },
  { path: RULE_FILE, text: `${POINTER_BLOCK}\n`, versionOf: ruleVersion }
]

export function plainEndings(text: string): string {
  return text.replaceAll('\r\n', '\n')
}

/** The version in the header of a SKILL.md. The first skills had none, so they count as 0. */
export function skillVersion(text: string): number {
  return statedVersion(text) ?? 0
}

/** Null when the header names no version. */
export function statedVersion(text: string): number | null {
  const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ''
  const version = /^[ \t]+version:[ \t]*["']?(\d+)["']?[ \t]*\r?$/m.exec(header)?.[1]
  return version === undefined ? null : Number(version)
}

function ruleVersion(text: string): number {
  const block = findBlock(text)
  return block.status === 'found' ? block.version : 0
}

export type FoundBlock =
  | { status: 'none' }
  | { status: 'damaged' }
  | { status: 'found'; version: number; start: number; end: number }

const MARKER = /^<!-- carbonide:briefs:(?:start v(\d+)|(end)) -->(?=[ \t]*\r?$)/gm

/** Finds the text between Carbonide's markers. Anything but one whole pair is damaged. */
export function findBlock(text: string): FoundBlock {
  const mentions = text.match(/carbonide:briefs:(?:start|end)/g)?.length ?? 0
  if (mentions === 0) {
    return { status: 'none' }
  }
  const [start, end, ...more] = [...text.matchAll(MARKER)]
  if (mentions !== 2 || !start?.[1] || !end?.[2] || more.length > 0) {
    return { status: 'damaged' }
  }
  return { status: 'found', version: Number(start[1]), start: start.index, end: end.index + end[0].length }
}

/** `text` is null when there is no file yet. */
export function addBlock(text: string | null, block: string): string {
  if (text === null) {
    return `${block}\n`
  }
  const found = findBlock(text)
  // A line feed after a last carriage return would make one line break of both, and `removeBlock` would take it out.
  const eol = text.endsWith('\r') ? '\r\n' : (/\r?\n/.exec(text)?.[0] ?? '\n')
  const ownLines = block.replaceAll('\n', eol)
  if (found.status === 'found') {
    return text.slice(0, found.start) + ownLines + text.slice(found.end)
  }
  if (text === '') {
    return ownLines
  }
  // The file ends the way it did before, which tells `removeBlock` what was added around the block.
  return text.endsWith('\n') ? `${text}${eol}${ownLines}${eol}` : `${text}${eol}${eol}${ownLines}`
}

/** Undoes `addBlock`. Null means that Carbonide created the file and nothing else is in it. */
export function removeBlock(text: string): string | null {
  const found = findBlock(text)
  if (found.status !== 'found') {
    return text
  }
  const before = text.slice(0, found.start)
  const after = text.slice(found.end)
  const lineEnd = /^[ \t]*\r?\n/.exec(after)?.[0]
  if (before === '' && lineEnd === after) {
    return null
  }
  const gap = lineEnd === undefined && after.trim() === '' ? /(?:\r?\n){1,2}$/ : /\r?\n$/
  // Without a blank line above it, someone moved the block, and the line break belongs to their text.
  const kept = /\n\r?\n$/.test(before) ? before.replace(gap, '') : before
  return kept + after.slice(lineEnd?.length ?? 0)
}
