import type { PartGroup, UnclearReason } from '../../../shared/graph'

/**
 * When a function runs: while the page is made, from an event such as a click or a submit, by itself after the page is
 * shown, or at a time that the code does not show.
 */
export type RunTime = 'made' | 'event' | 'later' | 'unknown'

/** What is known about a function that a page uses. */
export type FunctionFacts = {
  isServerAction: boolean
  /** `isUsed` tells whether something uses the result. */
  runs: ReadonlyArray<{ when: RunTime; isUsed: boolean }>
  /** Whether it, or a function that it calls, gets something from outside of the project. */
  loads: boolean
  /** Whether it, or a function that it calls, sends or changes something there. */
  sends: boolean
  /** Whether it sends a request that can be of both kinds. */
  maySend: boolean
}

export type Verdict = { group: Extract<PartGroup, 'reads' | 'does'> } | { group: 'unclear'; reason: UnclearReason }

/**
 * The one place that decides in which group a function of a page is. The first rule that fits counts:
 *
 * 1. A server action **does** something, whenever it runs.
 * 2. A function that neither gets nor changes anything outside of the project, such as one that formats a date, is no part.
 *    It is only counted.
 * 3. A function that runs from an event and that sends or changes something **does** something, also when it reads too.
 * 4. A function that is called while the page is made, and whose result is used, **reads**.
 * 5. Everything else is **unclear**, with the reason.
 *
 * What a component **shows** and what is **shown instead** is decided by `isListed` and `isShownInstead`.
 */
export function groupOf({ isServerAction, runs, loads, sends, maySend }: FunctionFacts): Verdict | null {
  if (isServerAction) {
    return { group: 'does' }
  }
  if (!loads && !sends && !maySend) {
    return null
  }
  const runsWhen = (when: RunTime): boolean => runs.some((run) => run.when === when)
  if (sends && runsWhen('event')) {
    return { group: 'does' }
  }
  if (runs.some(({ when, isUsed }) => when === 'made' && isUsed)) {
    return { group: 'reads' }
  }
  if (maySend && runsWhen('event')) {
    return { group: 'unclear', reason: 'may change something' }
  }
  if (runsWhen('made')) {
    return { group: 'unclear', reason: 'result not used' }
  }
  if (runsWhen('later')) {
    return { group: 'unclear', reason: 'runs by itself' }
  }
  return { group: 'unclear', reason: runsWhen('unknown') ? 'handed over' : 'only reads after an event' }
}

/**
 * Whether a component is a part. It is one when the page uses it directly, or when it reads or does something itself.
 * General building blocks and all other components are only counted.
 */
export function isListed(component: { isDirect: boolean; isBlock: boolean; actsItself: boolean }): boolean {
  return component.actsItself || (component.isDirect && !component.isBlock)
}

/**
 * The folders where projects keep the components that every page is built from. Other `ui` folders, such as `app/ui` and
 * `features/bikes/ui`, can have all components of a project.
 */
const BLOCK_FOLDER = /(^|\/)((components|packages|shared)\/ui|primitives|icons?|design-system)\/|^(src\/)?ui\//
/** Words that say how something looks or works, but not what it is about. */
const BLOCK_WORDS = new Set(
  (
    'accordion alert avatar back badge base body bold box breadcrumb button card center checkbox chip close col column ' +
    'container content danger dialog divider drawer dropdown external field flex footer form grid group header heading ' +
    'icon image input item label large layout link list loader loading main menu modal nav outline page pagination panel ' +
    'popover primary progress radio row secondary section select separator shell skeleton slider small spacer spinner ' +
    'stack submit switch tab table tabs tag text textarea title toast toggle tooltip typography wrapper'
  ).split(' ')
)

/**
 * Whether a component is a general building block, such as `Button`, `SubmitButton` or anything in `components/ui`. Its
 * name says only how it looks: `FactCard` is about facts, so it is none.
 */
export function isBuildingBlock(name: string, file: string): boolean {
  const words = name.split(/(?<=[a-z\d])(?=[A-Z])|_/).map((word) => word.toLowerCase())
  return BLOCK_FOLDER.test(file) || words.every((word) => BLOCK_WORDS.has(word))
}

/** Whether Next.js shows a file instead of the page. Only the files in the folder of the page itself count. */
export function isShownInstead(file: string, pageFile: string): boolean {
  const folder = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1)
  return folder(file) === folder(pageFile) && /^(loading|error|not-found)\.[a-z]+$/.test(file.slice(folder(file).length))
}
