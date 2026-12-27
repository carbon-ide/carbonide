import { isPermissionDecision, isPermissionMode } from '../../shared/adapters'
import type { InstructionFile, PermissionDecision, PermissionMode } from '../../shared/adapters'
import { HARNESS_CHILD_MESSAGE } from './child'
import { createFakeAdapter } from './fake'
import { loadProjectInstructions } from './instructions'
import type { AdapterSessionHandle } from './types'

type ChildStart = {
  type: typeof HARNESS_CHILD_MESSAGE.start
  sessionId: string
  cwd: string
  prompt: string
  permissionMode: PermissionMode
  model: string | null
  instructions?: InstructionFile[]
}

type ChildPermission = {
  type: 'carbonide.harness.permission'
  requestId: string
  decision: PermissionDecision
  feedback?: string
}

type ChildQuestion = {
  type: 'carbonide.harness.question'
  requestId: string
  answer: string
}

type ChildCancel = {
  type: typeof HARNESS_CHILD_MESSAGE.cancel
}

const adapter = createFakeAdapter()
let handle: AdapterSessionHandle | null = null
let buffer = ''
let ready: Promise<void> = Promise.resolve()

function writeEvent(event: { type?: string }): void {
  const line = `${JSON.stringify({ type: HARNESS_CHILD_MESSAGE.event, event })}\n`
  process.stdout.write(line, () => {
    if (event.type === 'session.ended') {
      process.exit(0)
    }
  })
}

async function start(message: ChildStart): Promise<void> {
  handle = await adapter.start({
    sessionId: message.sessionId,
    cwd: message.cwd,
    prompt: message.prompt,
    permissionMode: message.permissionMode,
    model: message.model,
    instructions: Array.isArray(message.instructions)
      ? message.instructions
      : loadProjectInstructions(message.cwd),
    emit: writeEvent
  })
}

function isStart(value: unknown): value is ChildStart {
  if (!value || typeof value !== 'object') {
    return false
  }
  const message = value as ChildStart
  return (
    message.type === HARNESS_CHILD_MESSAGE.start &&
    typeof message.sessionId === 'string' &&
    typeof message.cwd === 'string' &&
    typeof message.prompt === 'string' &&
    isPermissionMode(message.permissionMode)
  )
}

function dispatch(parsed: unknown): void {
  if (!parsed || typeof parsed !== 'object' || !handle) {
    return
  }
  const message = parsed as ChildPermission | ChildQuestion | ChildCancel
  if (message.type === HARNESS_CHILD_MESSAGE.permission && isPermissionDecision(message.decision)) {
    handle.answerPermission(message.requestId, message.decision, message.feedback)
    return
  }
  if (message.type === HARNESS_CHILD_MESSAGE.question && typeof message.answer === 'string') {
    handle.answerQuestion(message.requestId, message.answer)
    return
  }
  if (message.type === HARNESS_CHILD_MESSAGE.cancel) {
    handle.cancel()
  }
}

function handleLine(line: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(line) as unknown
  } catch {
    return
  }
  if (isStart(parsed)) {
    ready = start(parsed).catch(() => {
      process.exit(1)
    })
    return
  }
  void ready.then(() => {
    dispatch(parsed)
  })
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => {
  buffer += chunk
  const lines = buffer.split('\n')
  buffer = lines.pop() ?? ''
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed) {
      handleLine(trimmed)
    }
  }
})
