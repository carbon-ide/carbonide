import { randomUUID } from 'node:crypto'
import {
  FAKE_CAPABILITIES,
  type AdapterCapabilities,
  type PermissionDecision
} from '../../shared/adapters'
import type { AdapterSessionContext, AdapterSessionHandle, AgentAdapter } from './types'

type FakeSessionState = {
  cancelled: boolean
  cancelWaiters: Array<() => void>
  permission: { requestId: string; resolve: (decision: PermissionDecision) => void } | null
  /** What the user wrote with the last denial. */
  feedback: string | undefined
  question: { requestId: string; resolve: (answer: string) => void } | null
}

function onCancel(state: FakeSessionState): Promise<'cancelled'> {
  if (state.cancelled) {
    return Promise.resolve('cancelled')
  }
  return new Promise((resolve) => {
    state.cancelWaiters.push(() => resolve('cancelled'))
  })
}

function markCancelled(state: FakeSessionState): void {
  state.cancelled = true
  for (const waiter of state.cancelWaiters) {
    waiter()
  }
  state.cancelWaiters = []
}

/** What a vendor can report between two answers: reasoning, a group of tool calls and a plan. */
function emitActivity({ sessionId, emit }: AdapterSessionContext): void {
  emit({ type: 'reasoning', sessionId, text: 'I should look at ' })
  emit({ type: 'reasoning', sessionId, text: 'the page first.' })
  emit({ type: 'tool', sessionId, callId: 'search', name: 'Grep', target: 'Page' })
  emit({ type: 'tool.ended', sessionId, callId: 'search', status: 'completed', output: 'app/page.tsx' })
  emit({ type: 'tool', sessionId, callId: 'test', name: 'Bash', target: 'npm test' })
  emit({ type: 'tool.output', sessionId, callId: 'test', text: '1 failed\n' })
  emit({ type: 'tool.ended', sessionId, callId: 'test', status: 'error', exitCode: 1 })
  emit({ type: 'tool', sessionId, callId: 'edit', name: 'Edit', target: 'app/page.tsx' })
  emit({ type: 'tool.ended', sessionId, callId: 'edit', status: 'completed', diff: '@@ -1 +1 @@\n-one\n+two' })
  emit({ type: 'plan', sessionId, explanation: '1. Edit the page', steps: [] })
}

async function runFakeTurn(context: AdapterSessionContext, state: FakeSessionState, activity: boolean): Promise<void> {
  context.emit({
    type: 'text',
    sessionId: context.sessionId,
    text: `Working in ${context.cwd}: ${context.prompt}`
  })
  context.emit({
    type: 'tool',
    sessionId: context.sessionId,
    name: 'Read',
    target: 'AGENTS.md'
  })
  if (activity) {
    emitActivity(context)
  }

  if (state.cancelled) {
    return
  }

  if (context.permissionMode === 'supervised' || context.permissionMode === 'accept-edits') {
    const requestId = `${context.sessionId}:${randomUUID()}:permission`
    context.emit({
      type: 'permission',
      sessionId: context.sessionId,
      requestId,
      tool: 'Write',
      detail: 'Write a file in the run worktree'
    })
    const decision = await Promise.race([
      new Promise<PermissionDecision>((resolve) => {
        state.permission = { requestId, resolve }
      }),
      onCancel(state)
    ])
    state.permission = null
    if (decision === 'cancelled' || state.cancelled) {
      return
    }
    if (decision === 'deny') {
      context.emit({
        type: 'text',
        sessionId: context.sessionId,
        text: state.feedback ? `Permission denied: ${state.feedback}` : 'Permission denied.'
      })
      return
    }
  }

  if (state.cancelled) {
    return
  }

  const questionId = `${context.sessionId}:${randomUUID()}:question`
  context.emit({
    type: 'question',
    sessionId: context.sessionId,
    requestId: questionId,
    prompt: 'Which file should I update?',
    files: true
  })
  const answer = await Promise.race([
    new Promise<string>((resolve) => {
      state.question = { requestId: questionId, resolve }
    }),
    onCancel(state)
  ])
  state.question = null
  if (answer === 'cancelled' || state.cancelled) {
    return
  }

  const instructionNote =
    context.instructions.length > 0
      ? ` Loaded ${context.instructions.map((file) => file.path).join(', ')}.`
      : ' No project instruction files were found.'
  context.emit({
    type: 'text',
    sessionId: context.sessionId,
    text: `Updated ${answer}.${instructionNote}`
  })
}

async function startSession(context: AdapterSessionContext, activity: boolean): Promise<AdapterSessionHandle> {
  const state: FakeSessionState = {
    cancelled: false,
    cancelWaiters: [],
    permission: null,
    feedback: undefined,
    question: null
  }

  void runFakeTurn(context, state, activity).then(
    () => {
      context.emit({
        type: 'session.ended',
        sessionId: context.sessionId,
        reason: state.cancelled ? 'cancelled' : 'completed'
      })
    },
    (error: unknown) => {
      context.emit({
        type: 'session.ended',
        sessionId: context.sessionId,
        reason: 'error',
        error: error instanceof Error ? error.message : 'The fake adapter failed.'
      })
    }
  )

  return {
    sessionId: context.sessionId,
    cwd: context.cwd,
    answerPermission: (requestId, decision, feedback) => {
      if (state.permission?.requestId === requestId) {
        state.feedback = feedback
        state.permission.resolve(decision)
      }
    },
    answerQuestion: (requestId, answer) => {
      if (state.question?.requestId === requestId) {
        state.question.resolve(answer)
      }
    },
    cancel: () => {
      markCancelled(state)
    }
  }
}

/** With `activity`, each turn also reports reasoning, tool results and a plan before it asks. */
export function createFakeAdapter(
  capabilities: AdapterCapabilities = FAKE_CAPABILITIES,
  { activity = false }: { activity?: boolean } = {}
): AgentAdapter {
  return {
    provider: 'fake',
    capabilities: () => capabilities,
    start: (context) => startSession(context, activity),
    resume: async (context) => {
      if (!capabilities.resume) {
        throw new Error('The fake adapter cannot resume.')
      }
      return startSession(context, activity)
    }
  }
}
