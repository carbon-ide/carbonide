import { isVendorProvider, type AdapterProvider, type AdapterUsageWindow } from '../../shared/adapters'
import type { ThreadLink } from '../../shared/threads'
import type { Chat } from './chat'
import type { ChatState } from './chatState'
import { fileChip, modelChip, projectChip, type ContextChip } from './draft'
import { modelsOf, type ModelChoices } from './modelChoice'

export type MenuTrigger = { kind: '/' | '$' | '@'; query: string; start: number }

export type MenuOption = { key: string; label: string; detail: string } & (
  | { type: 'command'; command: string }
  /** Replaces what was typed after the trigger. */
  | { type: 'insert'; text: string }
  | { type: 'chip'; chip: ContextChip }
  | { type: 'thread'; link: ThreadLink }
)

const MAX_OPTIONS = 50

/** The picker that belongs to the word before the caret, or null. */
export function triggerAt(text: string, caret: number): MenuTrigger | null {
  const before = text.slice(0, caret)
  const command = /^\/(\S*)$/.exec(before)
  if (command) {
    return { kind: '/', query: command[1] ?? '', start: 0 }
  }
  const word = /(?:^|\s)([@$:])(\S*)$/.exec(before)
  if (!word) {
    return null
  }
  const query = word[2] ?? ''
  // Without two letters after it, a colon more often starts an emoticon such as `:D` or `:-D` than a skill.
  if (word[1] === ':' && !/^\p{L}{2}/u.test(query)) {
    return null
  }
  return { kind: word[1] === '@' ? '@' : '$', query, start: caret - query.length - 1 }
}

type Command = {
  command: string
  detail: string
  takesText?: boolean
  available?: (state: ChatState, takesGoal: boolean) => boolean
}

const COMMANDS: Command[] = [
  {
    command: 'compact',
    detail: 'Shorten the conversation for the agent',
    available: ({ agent }) => agent?.capabilities.compact === true
  },
  { command: 'clear', detail: 'Start an empty thread' },
  { command: 'new', detail: 'Start an empty thread, like /clear' },
  { command: 'reset', detail: 'Start an empty thread, like /clear' },
  { command: 'fork', detail: 'Go on in a new thread with this conversation' },
  { command: 'side', detail: 'Ask something in a side chat', takesText: true },
  { command: 'context', detail: 'Show what the agent works with' },
  { command: 'goal', detail: 'Set a goal for the agent', takesText: true, available: (_state, takesGoal) => takesGoal },
  { command: 'goal pause', detail: 'Keep the goal, but stop working on it', available: ({ goal }) => goal !== null },
  { command: 'goal resume', detail: 'Work on the goal again', available: ({ goal }) => goal !== null },
  { command: 'goal clear', detail: 'Remove the goal', available: ({ goal }) => goal !== null },
  {
    command: 'usage-limits',
    detail: 'Show how much of your plan is used',
    available: ({ agent }) => !agent || agent.capabilities.usageLimits === true
  }
]

/** Lower is better, and null is no match. The end of a path says more than its folders. */
function rank(name: string, query: string): number | null {
  const full = name.toLowerCase()
  const last = full.replace(/\/$/, '').split('/').at(-1) ?? full
  const at = [last.startsWith(query), last.includes(query), full.includes(query)].indexOf(true)
  return at < 0 ? null : at
}

function matching<T>(entries: T[], query: string, name: (entry: T) => string): T[] {
  const needle = query.toLowerCase()
  return entries
    .flatMap((entry) => {
      const place = rank(name(entry), needle)
      return place === null ? [] : [{ entry, place }]
    })
    .sort((left, right) => left.place - right.place)
    .map(({ entry }) => entry)
}

function chipOption(chip: ContextChip, detail: string): MenuOption {
  return { type: 'chip', key: chip.id, label: chip.label, detail, chip }
}

export function menuOptions(
  trigger: MenuTrigger | null,
  { state, root, earlier, agents, catalog }: Pick<Chat, 'state' | 'root' | 'agents' | 'catalog'> & {
    earlier: ThreadLink[]
  },
  /** The provider that the model picker shows. */
  picked?: AdapterProvider,
  /** The agent that would get the message can work on a goal. */
  takesGoal = true
): MenuOption[] {
  if (!trigger) {
    return []
  }
  const { kind, query } = trigger
  if (kind === '/') {
    return COMMANDS.filter(
      ({ command, available }) => command.startsWith(query.toLowerCase()) && (available?.(state, takesGoal) ?? true)
    ).map(({ command, detail, takesText }) => {
      const shown = { key: command, label: `/${command}`, detail }
      return takesText ? { ...shown, type: 'insert', text: `/${command} ` } : { ...shown, type: 'command', command }
    })
  }
  if (kind === '$') {
    return matching(catalog.skills, query, (skill) => skill.name)
      .slice(0, MAX_OPTIONS)
      .map(({ name, description }) => ({
        type: 'insert',
        key: name,
        label: name,
        detail: description,
        text: `$${name} `
      }))
  }
  const own = state.agent ? (picked ?? state.agent.provider) : null
  const models = (agents ?? [])
    // The host also lists its test agent, which does no work.
    .filter(({ provider }) => isVendorProvider(provider))
    // Only the first message can name a model of any agent. Later, the model picker changes the agent.
    .filter(({ provider, available, login }) =>
      own ? provider === own : available && (login === null || login.state === 'ready')
    )
    .flatMap(({ provider, capabilities }) => capabilities.models.map(({ id, label }) => ({ provider, id, label })))
  return [
    ...matching(root ? [projectChip(root)] : [], query, (chip) => chip.label).map((chip) => chipOption(chip, 'Project')),
    ...matching(earlier, query, (link) => link.title).map(
      (link): MenuOption => ({ type: 'thread', key: `thread:${link.id}`, label: link.title, detail: 'Thread', link })
    ),
    ...matching(models, query, (model) => model.label).map((model) => chipOption(modelChip(model), 'Model')),
    ...matching(catalog.files, query, (path) => path)
      .slice(0, MAX_OPTIONS)
      .map((path) => chipOption(fileChip(path), path.endsWith('/') ? 'Folder' : 'File'))
  ].slice(0, MAX_OPTIONS)
}

export type TypedCommand = { name: 'compact' | 'clear' | 'fork' | 'context' | 'goal' | 'usage-limits'; text: string }

/**
 * Another word after the slash can be a command of the agent itself, so it is sent like any message. `/new` and `/reset`
 * are other names for `/clear`, because Claude would clear its conversation inside the thread for them.
 */
export function typedCommand(message: string): TypedCommand | null {
  const match = /^\/(compact|clear|new|reset|fork|context|goal|usage-limits)(?:\s+([\s\S]*))?$/.exec(message.trim())
  if (!match) {
    return null
  }
  const typed = match[1]
  const name = (typed === 'new' || typed === 'reset' ? 'clear' : typed) as TypedCommand['name']
  return { name, text: match[2]?.trim() ?? '' }
}

export function describeContext(
  { state, root, choice: chosen, agents }: Pick<Chat, 'state' | 'root' | 'choice' | 'agents'>,
  picker?: Pick<ModelChoices, 'choice' | 'adapters' | 'preferences'>
): string {
  const { agent, cwd, instructions, goal } = state
  const choice = picker?.choice ?? chosen
  const adapter = (picker?.adapters ?? agents)?.find(({ provider }) => provider === choice?.provider)
  const listed = adapter ? modelsOf(adapter, picker?.preferences.customModels) : []
  const model = listed.find(({ id }) => id === choice?.model)?.label ?? choice?.model
  return [
    `Agent: ${agent ? agent.label : 'chosen with the first message'}`,
    model ? `Model: ${model}` : null,
    `Folder: ${cwd ?? root ?? 'none'}`,
    `Instruction files: ${instructions.length > 0 ? instructions.join(', ') : 'none reported yet'}`,
    goal ? `Goal: ${goal.objective}${goal.status ? ` (${goal.status})` : ''}` : null
  ]
    .filter(Boolean)
    .join('\n')
}

/** `limits` were read for the picked model, so they are newer than what came with a turn. */
export function describeUsage({ usage: reported, agent }: ChatState, limits: AdapterUsageWindow[] = []): string {
  const usage = limits.length > 0 ? limits : reported
  if (!usage || usage.length === 0) {
    return agent && !agent.capabilities.usageLimits
      ? `${agent.label} does not report usage limits.`
      : 'No usage limits were reported yet. They arrive with a turn.'
  }
  return usage
    .map(({ label, usedPercent, resetsAt }) => {
      const reset = resetsAt ? `, resets ${new Date(resetsAt * 1000).toLocaleString()}` : ''
      return `${label}: ${Math.round(usedPercent)}% used${reset}`
    })
    .join('\n')
}
