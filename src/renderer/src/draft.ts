import {
  CONTEXT_LIMIT,
  MESSAGE_LIMIT,
  attachmentsProblem,
  mediaKind,
  pathProblem,
  type ChatCatalog,
  type ChatFile,
  type ChatPrompt,
  type ChatSkill,
  type FilesResult
} from '../../shared/chat'
import type { ChosenModel, ContextChip, ThreadDraft, ThreadLink } from '../../shared/threads'

export type { ChosenModel, ContextChip } from '../../shared/threads'

/** A message with everything that goes with it. The passages that it quotes are already in the text. */
export type Draft = {
  text: string
  files: ChatFile[]
  chips: ContextChip[]
  threads?: ThreadLink[]
  /** The thread's draft that the text was made of, when it is more than what the user typed. */
  source?: ThreadDraft
}

export const EMPTY_DRAFT: Draft = { text: '', files: [], chips: [] }

/** The files of a message. Nothing but the path is known about one that did not come from the composer. */
export function filesOf(paths: string[] = [], known: ChatFile[] = []): ChatFile[] {
  return paths.map(
    (path) =>
      known.find((file) => file.path === path) ?? {
        kind: mediaKind(path) ?? 'file',
        path,
        name: path.split(/[\\/]/).at(-1) || path,
        size: 0
      }
  )
}

/** The message that a thread holds, without the passages that it quotes. */
export function draftOf({ text, files, attached, chips = [], threads }: ThreadDraft): Draft {
  return { text, files: filesOf(files, attached), chips, ...(threads.length > 0 ? { threads } : {}) }
}

/** The fields of a thread's draft for a message. What it quotes and its review comments stay as they are. */
export function threadDraftOf({
  text,
  files,
  chips,
  threads = []
}: Draft): Omit<ThreadDraft, 'quote' | 'citations' | 'comments'> {
  return {
    text,
    files: files.map(({ path }) => path),
    attached: files.length > 0 ? files : undefined,
    chips: chips.length > 0 ? chips : undefined,
    threads
  }
}

/** The host refuses a message without text, so files or chips alone still say what they are for. */
const ONLY_CONTEXT = 'Look at what I attached.'

export function isEmptyDraft({ text, files, chips, threads = [] }: Draft): boolean {
  const attached = files.length + threads.length
  return text.trim().length === 0 && attached === 0 && chips.every((chip) => chip.kind === 'model')
}

export function draftModel(draft: Draft): ChosenModel | null {
  return draft.chips.find((chip) => chip.model)?.model ?? null
}

/** A chip replaces the one with the same id, and a message has one model at most. */
export function withChip(draft: Draft, chip: ContextChip): Draft {
  const others = draft.chips.filter((other) => other.id !== chip.id && (chip.kind !== 'model' || other.kind !== 'model'))
  return { ...draft, chips: [...others, chip] }
}

/** Which of the described files the message can still take, and why it cannot take the others. */
export function acceptFiles(files: ChatFile[], result: FilesResult): { accepted: ChatFile[]; problem: string | null } {
  const accepted: ChatFile[] = []
  const problems = [...result.errors]
  for (const file of result.files) {
    if ([...files, ...accepted].some((other) => other.path === file.path)) {
      continue
    }
    const refused = attachmentsProblem([...files, ...accepted, file])
    if (refused) {
      problems.push(refused)
    } else {
      accepted.push(file)
    }
  }
  return { accepted, problem: problems.length > 0 ? [...new Set(problems)].join(' ') : null }
}

/** Refers to other threads of the project, to each one only once. The agent gets their messages with this one. */
export function withThreads(draft: Draft, links: ThreadLink[]): Draft {
  const threads = [...(draft.threads ?? [])]
  for (const link of links) {
    if (!threads.some(({ id }) => id === link.id)) {
      threads.push(link)
    }
  }
  return { ...draft, threads }
}

/** The names after a `$`. A name can have spaces, so the longest skill that fits is the one that is meant. */
function skillNames(text: string, skills: Array<Pick<ChatSkill, 'name'>>): string[] {
  if (skills.length === 0) {
    return []
  }
  const names = skills
    .map((skill) => skill.name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
    .sort((left, right) => right.length - left.length)
  const pattern = new RegExp(`(?:^|\\s)\\$(${names.join('|')})(?![\\p{L}\\p{N}_-])`, 'gu')
  return [...text.matchAll(pattern)].map((match) => match[1] ?? '')
}

/** The text has a `$` word that is none of these skills. It can be a skill that was not loaded yet. */
export function namesUnknownSkill(text: string, skills: ChatSkill[]): boolean {
  return [...text.matchAll(/(?:^|\s)\$(?=\S)/g)].length > skillNames(text, skills).length
}

function skillsIn(text: string, skills: ChatSkill[]): string[] {
  const named = new Set(skillNames(text, skills))
  return skills
    .filter((skill) => named.has(skill.name))
    .map((skill) => `Use the skill "${skill.name}". Read ${skill.path} and follow it.`)
}

/** Says which skills that the text names were left out and why, also when another skill has the same name. */
export function leftOutNotes(text: string, { skills, leftOut = [] }: ChatCatalog): string[] {
  const named = new Set(skillNames(text, [...skills, ...leftOut]))
  return leftOut
    .filter((skill) => named.has(skill.name))
    .map((skill) => `The skill "${skill.name}" was not used. ${skill.reason}`)
}

export function toMessage({ text, files, chips }: Draft, skills: ChatSkill[] = []): ChatPrompt {
  const context = [...skillsIn(text, skills), ...chips.flatMap((chip) => (chip.text ? [chip.text] : []))]
  return {
    // Spaces at the start of a line can be Markdown, so only empty lines go.
    prompt: text.replace(/^(?:[^\S\n]*\n)+/, '').trimEnd() || ONLY_CONTEXT,
    attachments: files.length > 0 ? files.map(({ kind, path }) => ({ kind, path })) : undefined,
    context: context.length > 0 ? context.join('\n\n') : undefined
  }
}

/** Why the message cannot be sent, or null. */
export function draftProblem(draft: Draft): string | null {
  const { prompt, context } = toMessage(draft)
  if (prompt.length > MESSAGE_LIMIT) {
    const limit = MESSAGE_LIMIT.toLocaleString('en-US')
    return `The message has ${prompt.length.toLocaleString('en-US')} characters. The limit is ${limit}.`
  }
  // Leaves room for the skills that are added when the message is sent.
  if ((context?.length ?? 0) > CONTEXT_LIMIT - 10_000) {
    return 'The quotes and threads are too long together. Remove one.'
  }
  return draft.chips.map(chipProblem).find((problem) => problem !== null) ?? attachmentsProblem(draft.files)
}

/** Why a message cannot mention this, or null. A draft that was stashed earlier can still have such a chip. */
export function chipProblem({ kind, label, path }: ContextChip): string | null {
  // An older stash has chips without `path`. Their label starts with it.
  const hasPath = kind === 'file' || kind === 'project' || kind === 'review'
  return hasPath ? pathProblem(path ?? label) : null
}

function shorten(text: string, length = 40): string {
  const line = text.trim().replace(/\s+/g, ' ')
  return line.length > length ? `${line.slice(0, length - 1)}…` : line
}

function quote(text: string): string {
  return text
    .trim()
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')
}

/** A text after the passages that it is about. */
export function quoted(citations: string[], text: string): string {
  return [...citations.map(quote), text].join('\n\n')
}

/** The draft as one text, for a reply that can carry nothing else. */
export function toReply(draft: Draft, skills: ChatSkill[]): string {
  const { prompt, context } = toMessage(draft, skills)
  const files = draft.files.map(({ kind, path }) => `Attached ${kind}: ${path}`)
  return [prompt, context, ...files].filter(Boolean).join('\n\n')
}

export function quoteChip(from: 'reply' | 'plan', text: string, comment: string): ContextChip {
  const note = comment.trim()
  return {
    id: crypto.randomUUID(),
    kind: 'quote',
    label: `Quote: ${shorten(note || text)}`,
    text: `About this part of your ${from}:\n${quote(text)}${note ? `\nMy comment: ${note}` : ''}`
  }
}

/** A part of the terminal that the person selected. Agents get nothing else of it. */
export function terminalChip(text: string): ContextChip {
  return {
    id: crypto.randomUUID(),
    kind: 'quote',
    label: `Terminal: ${shorten(text)}`,
    text: `Output from my terminal:\n${quote(text)}`
  }
}

/** A test that failed when the person ran the tests. The same failure is attached only once. */
export function testChip(path: string, name: string, message: string, line: number | null): ContextChip {
  return {
    id: `test:${path}:${name}`,
    kind: 'quote',
    label: `Failed test: ${shorten(name)}`,
    text: `I ran the tests of my project, and this failed in ${path}${line === null ? '' : `, line ${line}`}:\n${quote(`${name}\n${message}`)}`
  }
}

/** More output than this is cut at the start, because the reason of a failure is mostly at the end. */
const MAX_TEST_OUTPUT_QUOTED = 10_000

export function testOutputChip(output: string): ContextChip {
  const end = output.trim().slice(-MAX_TEST_OUTPUT_QUOTED)
  return {
    id: 'test-output',
    kind: 'quote',
    label: 'Output of the failed tests',
    text: `I ran the tests of my project, and they failed. The end of the output:\n${quote(end)}`
  }
}

export function reviewChip(path: string, comment: string): ContextChip {
  return {
    id: crypto.randomUUID(),
    kind: 'review',
    label: `${path}: ${shorten(comment)}`,
    path,
    text: `Review comment on your change to ${path}: ${comment.trim()}`
  }
}

export function fileChip(path: string): ContextChip {
  return {
    id: `file:${path}`,
    kind: 'file',
    label: path,
    path,
    text: `Mentioned ${path.endsWith('/') ? 'folder' : 'file'}: ${path}`
  }
}

/** `line 13`, or `lines 13 to 15`. */
export function linesText(from: number, to: number): string {
  return from === to ? `line ${from}` : `lines ${from} to ${to}`
}

/** More code than this is only named, because the agent can read the file itself. */
const MAX_QUOTED_CODE = 10_000
/** The agent may not find the version of a run, so much more of it is sent. */
const MAX_QUOTED_VERSION = 100_000

/** Some lines of a file, with their code as the user sees it. `version` says which one it is, if it is not the project's. */
export function linesChip(path: string, from: number, code: string[], version?: string): ContextChip {
  const to = from + code.length - 1
  const lines = linesText(from, to)
  const about = `About ${lines} of ${path}${version ? ` in the version of ${version}` : ''}`
  const quoted = code.map((line, index) => `${from + index}: ${line}`).join('\n')
  const leftOut = version
    ? ' The lines are too long for this message and were left out. The file that you can read may be another version.'
    : ''
  return {
    // The same lines of two versions can go together, to have them compared.
    id: `lines:${path}:${from}-${to}${version ? `:${version}` : ''}`,
    kind: 'file',
    label: `${path.split('/').at(-1)} ${lines}${version ? `, ${version}` : ''}`,
    path,
    text: quoted.length > (version ? MAX_QUOTED_VERSION : MAX_QUOTED_CODE) ? `${about}.${leftOut}` : `${about}:\n${quoted}`
  }
}

export function projectChip(root: string): ContextChip {
  return {
    id: `project:${root}`,
    kind: 'project',
    label: root,
    path: root,
    text: `Mentioned project folder: ${root}. You may be working in an isolated copy of it.`
  }
}

export function modelChip(model: ChosenModel): ContextChip {
  return { id: `model:${model.provider}:${model.id}`, kind: 'model', label: model.label, model }
}

export type StashedDraft = { id: string; draft: Draft }

const STASH_PREFIX = 'carbonide.chat.stash:'

function stashKey(root: string): string {
  return STASH_PREFIX + root
}

/** The saved text of the stashes of all projects. Null when one of them cannot be read. */
export function stashedTexts(): string[] | null {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? '')
    const texts = keys.filter((key) => key.startsWith(STASH_PREFIX)).map((key) => localStorage.getItem(key) ?? '')
    return texts.every((text) => Array.isArray(JSON.parse(text))) ? texts : null
  } catch {
    return null
  }
}

function isDraft(value: Partial<Draft> | null | undefined): value is Draft {
  return typeof value?.text === 'string' && Array.isArray(value.files) && Array.isArray(value.chips)
}

export function readStash(root: string | null): StashedDraft[] {
  if (!root) {
    return []
  }
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(stashKey(root)) ?? '[]')
    return Array.isArray(saved) ? saved.filter((entry: StashedDraft | null) => isDraft(entry?.draft)) : []
  } catch {
    return []
  }
}

const stashListeners = new Set<(root: string) => void>()

/** Tells about each change of the stash of a project. A project can have several composers. Returns how to end it. */
export function watchStash(root: string, onChange: () => void): () => void {
  const listener = (changed: string): void => {
    if (changed === root) {
      onChange()
    }
  }
  stashListeners.add(listener)
  return () => {
    stashListeners.delete(listener)
  }
}

/** Returns false when there is no room left, so the caller can keep the draft. */
export function writeStash(root: string, stash: StashedDraft[]): boolean {
  try {
    localStorage.setItem(stashKey(root), JSON.stringify(stash))
  } catch {
    return false
  }
  for (const listener of [...stashListeners]) {
    listener(root)
  }
  return true
}
