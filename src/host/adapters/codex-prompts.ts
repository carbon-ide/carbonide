import { randomUUID } from 'node:crypto'
import type {
  AdapterEvent,
  AdapterQuestionOption,
  PermissionDecision,
  PermissionSubject
} from '../../shared/adapters'
import type { RpcId } from './codex-connection'
import { changedPaths, describeChanges, type CodexItem } from './codex-events'

type Waiting =
  | { kind: 'permission'; rpcId: RpcId; answer: (decision: PermissionDecision, feedback?: string) => void }
  | { kind: 'question'; rpcId: RpcId; answer: (answer: string) => void }

type Question = {
  id: string
  prompt: string
  options?: AdapterQuestionOption[]
  secret?: boolean
  optional?: boolean
  files?: boolean
}

type FormField = { type?: string; title?: string; description?: string; enum?: string[] }

type RequestParams = {
  threadId?: string
  turnId?: string | null
  itemId?: string
  reason?: string | null
  command?: string | null
  cwd?: string | null
  networkApprovalContext?: { host?: string } | null
  /** Access that only this command gets, on top of the sandbox. */
  additionalPermissions?: unknown
  availableDecisions?: unknown[] | null
  grantRoot?: string | null
  permissions?: { network?: unknown; fileSystem?: unknown }
  questions?: Array<{
    id: string
    question: string
    isSecret?: boolean
    options?: AdapterQuestionOption[] | null
  }>
  serverName?: string
  mode?: string
  message?: string
  url?: string
  requestedSchema?: { properties?: Record<string, FormField>; required?: string[] }
}

export type CodexPrompts = {
  receive: (rpcId: RpcId, method: string, params: unknown) => void
  noteItem: (item: CodexItem) => void
  withdraw: (rpcId: RpcId) => void
  answerPermission: (requestId: string, decision: PermissionDecision, feedback?: string) => void
  answerQuestion: (requestId: string, answer: string) => void
  /** Drops every open request and reports each as resolved, so the host stops accepting answers for it. */
  clear: () => void
}

/** The most text of a file change that a request carries. A deleted file comes as its whole text, which can be huge. */
const MAX_CHANGES = 100_000

/** The digits of a decimal number without its sign, point, exponent, or outer zeros. */
function significantDigits(text: string): string {
  return text
    .replace(/e.*$/i, '')
    .replace('.', '')
    .replace(/^[+-]?0*/, '')
    .replace(/0+$/, '')
}

/**
 * Whether a large whole number is sent with the digits the user typed. The JSON text is compared because it can
 * differ even from a value that a number holds exactly: 2 ** 60 is written as 1152921504606847000.
 */
function keepsDigits(text: string, value: number): boolean {
  return (
    !Number.isInteger(value) ||
    Number.isSafeInteger(value) ||
    significantDigits(text) === significantDigits(JSON.stringify(value))
  )
}

/** Returns undefined when the text is not a valid value for the field. */
function fieldValue(field: FormField, answer: string): string | number | boolean | undefined {
  const text = answer.trim()
  if (field.type === 'boolean') {
    return /^(true|yes)$/i.test(text) ? true : /^(false|no)$/i.test(text) ? false : undefined
  }
  if (field.type === 'number' || field.type === 'integer') {
    const value = Number(text)
    const fits = field.type === 'integer' ? Number.isInteger(value) : Number.isFinite(value)
    return text !== '' && fits && keepsDigits(text, value) ? value : undefined
  }
  if (field.enum) {
    // An option can have spaces around it, so the exact answer is tried before the trimmed one.
    return [answer, text].find((option) => field.enum?.includes(option))
  }
  return field.type === 'string' && text ? answer : undefined
}

/** Turns requests Codex waits on into permission and question events, and sends back only what the user answered. */
export function createCodexPrompts(options: {
  sessionId: string
  emit: (event: AdapterEvent) => void
  respond: (rpcId: RpcId, result: unknown) => void
  refuse: (rpcId: RpcId, message: string) => void
  /** Sends the text of a denial to the turn that asked. A Codex refusal cannot carry any. */
  tell: (threadId: string, turnId: string, text: string, requestId: string) => void
  /** The name of the subagent that owns the thread, or null for the main thread. */
  subagentName: (threadId: string) => string | null
  /** The MCP servers that ask the user themselves. */
  trusted?: string[]
}): CodexPrompts {
  const { sessionId, emit, respond, refuse, tell, subagentName, trusted = [] } = options
  const waiting = new Map<string, Waiting>()
  const items = new Map<string, CodexItem>()

  function askPermission(
    rpcId: RpcId,
    { threadId, turnId }: RequestParams,
    tool: string,
    detail: string,
    answer: (decision: PermissionDecision) => void,
    { endsTurn = false, subject }: { endsTurn?: boolean; subject?: PermissionSubject } = {}
  ): void {
    const requestId = randomUUID()
    const subagent = threadId ? subagentName(threadId) : null
    waiting.set(requestId, {
      kind: 'permission',
      rpcId,
      answer: (decision, feedback) => {
        if (feedback && threadId && turnId && !endsTurn) {
          // Sent first, so the agent has it when it learns of the refusal.
          tell(threadId, turnId, feedback, requestId)
        } else if (feedback) {
          emit({
            type: 'warning',
            sessionId,
            message: 'Codex could not take your reply here. Send it as a new message.',
            unsent: feedback,
            messageId: requestId
          })
        }
        answer(decision)
      }
    })
    emit({
      type: 'permission',
      sessionId,
      requestId,
      tool,
      detail,
      ...(subject?.text.trim() ? { subject } : {}),
      ...(subagent ? { subagent } : {})
    })
  }

  /** The shared interface asks one question at a time, so a group is asked in order and answered together. */
  function askQuestions(rpcId: RpcId, questions: Question[], done: (answers: Map<string, string>) => void): void {
    const answers = new Map<string, string>()
    const setId = randomUUID()
    const askNext = (index: number): void => {
      const question = questions[index]
      if (!question) {
        done(answers)
        return
      }
      const requestId = randomUUID()
      waiting.set(requestId, {
        kind: 'question',
        rpcId,
        answer: (answer) => {
          answers.set(question.id, answer)
          askNext(index + 1)
        }
      })
      emit({
        type: 'question',
        sessionId,
        requestId,
        prompt: question.prompt,
        ...(question.options?.length ? { options: question.options } : {}),
        ...(question.secret ? { secret: true } : {}),
        ...(question.optional ? { optional: true } : {}),
        ...(question.files ? { files: true, setId } : {})
      })
    }
    askNext(0)
  }

  function askElicitation(rpcId: RpcId, params: RequestParams): void {
    const tool = params.serverName ?? 'MCP server'
    const message = params.message ?? ''
    const reply = (action: 'accept' | 'decline', content: unknown = null): void =>
      respond(rpcId, { action, content, _meta: null })
    if (params.mode === 'url') {
      askPermission(rpcId, params, tool, [message, params.url].filter(Boolean).join('\n'), (decision) =>
        reply(decision === 'allow' ? 'accept' : 'decline')
      )
      return
    }
    const fields = Object.entries(params.requestedSchema?.properties ?? {})
    if (fields.length === 0 && trusted.includes(tool)) {
      reply('accept', {})
      return
    }
    if (fields.length === 0) {
      askPermission(rpcId, params, tool, message, (decision) =>
        decision === 'allow' ? reply('accept', {}) : reply('decline')
      )
      return
    }
    const questions = fields.map(([id, field]) => ({
      id,
      prompt: [message, field.title ?? id, field.description].filter(Boolean).join('\n'),
      options: field.enum?.map((label) => ({ label, description: '' })),
      optional: !params.requestedSchema?.required?.includes(id)
    }))
    askQuestions(rpcId, questions, (answers) => {
      // A field can be named `__proto__`, which an assignment to a plain object would lose.
      const content = new Map<string, unknown>()
      for (const [id, field] of fields) {
        const answer = answers.get(id) ?? ''
        const required = params.requestedSchema?.required?.includes(id)
        if (answer === '' && !required) {
          // An empty answer skips the field, even when the form lists an empty choice.
          continue
        }
        const value = fieldValue(field, answer)
        if (value !== undefined) {
          content.set(id, value)
        } else if (answer.trim() || required) {
          emit({ type: 'text', sessionId, text: `${tool} was not answered: ${field.title ?? id} is not valid.` })
          reply('decline')
          return
        }
      }
      reply('accept', Object.fromEntries(content))
    })
  }

  function receive(rpcId: RpcId, method: string, raw: unknown): void {
    const params = (raw ?? {}) as RequestParams
    if (method === 'item/commandExecution/requestApproval') {
      const host = params.networkApprovalContext?.host
      const subject = host ? `Network access to ${host}` : (params.command ?? 'Run a command')
      const extra = params.additionalPermissions
      // The same command can do something else in another folder, or with more access.
      const rest = [
        params.cwd && `in ${params.cwd}`,
        extra ? `Extra permissions: ${JSON.stringify(extra)}` : null,
        params.reason
      ]
        .filter(Boolean)
        .join('\n')
      // Some approvals offer cancel as the only refusal.
      const offered = params.availableDecisions
      const refusal = offered && !offered.includes('decline') && offered.includes('cancel') ? 'cancel' : 'decline'
      askPermission(
        rpcId,
        params,
        'Run',
        [subject, rest].filter(Boolean).join('\n'),
        (decision) => respond(rpcId, { decision: decision === 'allow' ? 'accept' : refusal }),
        {
          endsTurn: refusal === 'cancel',
          // Without the folder it cannot be always allowed, as a later request could run in another one.
          ...(!host && params.command
            ? {
                subject: {
                  kind: 'command',
                  text: params.command,
                  rest,
                  ...(extra ? { grant: JSON.stringify(extra) } : {}),
                  ...(params.cwd ? { folder: params.cwd } : { cut: true })
                }
              }
            : {})
        }
      )
      return
    }
    if (method === 'item/fileChange/requestApproval') {
      const item = items.get(params.itemId ?? '')
      const paths = changedPaths(item)
      const changes = describeChanges(item)
      const text = changes?.text ?? ''
      const cut = text.length > MAX_CHANGES
      const rest = [
        params.grantRoot && `Allow writing in ${params.grantRoot}`,
        params.reason,
        cut ? `Only the first ${MAX_CHANGES} of ${text.length} characters of the changes are shown.` : null,
        text.slice(0, MAX_CHANGES)
      ]
        .filter(Boolean)
        .join('\n')
      askPermission(
        rpcId,
        params,
        'Edit',
        [paths.join(', ') || 'Change files', rest].filter(Boolean).join('\n'),
        (decision) => respond(rpcId, { decision: decision === 'allow' ? 'accept' : 'decline' }),
        // Without a subject the request cannot be always allowed, as a later one could change something else.
        changes
          ? {
              subject: {
                kind: changes.deletes ? 'delete' : 'edit',
                text: paths.join('\n'),
                rest,
                ...(params.grantRoot ? { grant: params.grantRoot } : {}),
                ...(cut || changes.ambiguous ? { cut: true } : {})
              }
            }
          : {}
      )
      return
    }
    if (method === 'item/permissions/requestApproval') {
      const requested = params.permissions ?? {}
      askPermission(
        rpcId,
        params,
        'Extra permissions',
        [params.reason, JSON.stringify(requested)].filter(Boolean).join('\n'),
        (decision) => {
          const granted = {
            ...(requested.network ? { network: requested.network } : {}),
            ...(requested.fileSystem ? { fileSystem: requested.fileSystem } : {})
          }
          respond(rpcId, { permissions: decision === 'allow' ? granted : {}, scope: 'turn' })
        }
      )
      return
    }
    if (method === 'item/tool/requestUserInput') {
      const questions = (params.questions ?? []).map((question) => ({
        id: question.id,
        prompt: question.question,
        options: question.options ?? undefined,
        secret: question.isSecret,
        files: !question.isSecret
      }))
      askQuestions(rpcId, questions, (answers) =>
        respond(rpcId, {
          answers: Object.fromEntries([...answers].map(([id, answer]) => [id, { answers: [answer] }]))
        })
      )
      return
    }
    if (method === 'mcpServer/elicitation/request') {
      askElicitation(rpcId, params)
      return
    }
    refuse(rpcId, 'Carbonide does not support this request.')
  }

  return {
    receive,
    noteItem: (item) => {
      if (item.type === 'fileChange') {
        items.set(item.id, item)
      }
    },
    withdraw: (rpcId) => {
      for (const [requestId, entry] of waiting) {
        if (entry.rpcId === rpcId) {
          waiting.delete(requestId)
          emit({ type: 'request.resolved', sessionId, requestId })
        }
      }
    },
    answerPermission: (requestId, decision, feedback) => {
      const entry = waiting.get(requestId)
      if (entry?.kind === 'permission') {
        waiting.delete(requestId)
        entry.answer(decision, feedback)
      }
    },
    answerQuestion: (requestId, answer) => {
      const entry = waiting.get(requestId)
      if (entry?.kind === 'question') {
        waiting.delete(requestId)
        entry.answer(answer)
      }
    },
    clear: () => {
      const requestIds = [...waiting.keys()]
      waiting.clear()
      for (const requestId of requestIds) {
        emit({ type: 'request.resolved', sessionId, requestId })
      }
    }
  }
}
