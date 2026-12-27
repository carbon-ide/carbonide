import type { HostRequest, HostResponse } from '../../shared/ipc'
import type { SessionHost } from './session'

export async function handleAdapterRequest(
  sessions: SessionHost,
  request: Extract<HostRequest, { type: `adapter.${string}` }>
): Promise<HostResponse> {
  if (request.type === 'adapter.list') {
    return { id: request.id, type: 'adapter.listed', adapters: await sessions.list() }
  }
  if (request.type === 'adapter.start') {
    const result = await sessions.start({
      provider: request.provider,
      cwd: request.cwd,
      prompt: request.prompt,
      permissionMode: request.permissionMode,
      model: request.model,
      effort: request.effort,
      serviceTier: request.serviceTier,
      attachments: request.attachments,
      plan: request.plan,
      goal: request.goal,
      mcpServers: request.mcpServers,
      trustProject: request.trustProject
    })
    return result.ok
      ? { id: request.id, type: 'adapter.started', sessionId: result.sessionId }
      : { id: request.id, type: 'adapter.rejected', error: result.error }
  }
  if (request.type === 'adapter.resume') {
    const result = await sessions.resume({
      sessionId: request.sessionId,
      prompt: request.prompt,
      permissionMode: request.permissionMode,
      model: request.model,
      effort: request.effort,
      serviceTier: request.serviceTier,
      attachments: request.attachments,
      plan: request.plan,
      goal: request.goal
    })
    return result.ok
      ? { id: request.id, type: 'adapter.started', sessionId: result.sessionId }
      : { id: request.id, type: 'adapter.rejected', error: result.error }
  }
  if (request.type === 'adapter.steer') {
    const result = await sessions.steer(request.sessionId, request.text, request.attachments)
    return result.ok
      ? { id: request.id, type: 'adapter.steered' }
      : { id: request.id, type: 'adapter.rejected', error: result.error }
  }
  if (request.type === 'adapter.compact') {
    const result = await sessions.compact(request.sessionId)
    return result.ok
      ? { id: request.id, type: 'adapter.started', sessionId: result.sessionId }
      : { id: request.id, type: 'adapter.rejected', error: result.error }
  }
  if (request.type === 'adapter.rewind') {
    const result = await sessions.rewind(request.sessionId, request.checkpointId)
    return result.ok
      ? { id: request.id, type: 'adapter.rewound', changed: result.changed, skipped: result.skipped }
      : { id: request.id, type: 'adapter.rejected', error: result.error }
  }
  if (request.type === 'adapter.control') {
    const result = await sessions.control(request.sessionId, request.control)
    return result.ok
      ? { id: request.id, type: 'adapter.controlled' }
      : { id: request.id, type: 'adapter.rejected', error: result.error }
  }
  if (request.type === 'adapter.cancel') {
    const result = sessions.cancel(request.sessionId)
    return result.ok
      ? { id: request.id, type: 'adapter.cancelled' }
      : { id: request.id, type: 'adapter.rejected', error: result.error }
  }
  if (request.type === 'adapter.permission') {
    const result = sessions.answerPermission(request.sessionId, request.requestId, request.decision)
    return result.ok
      ? { id: request.id, type: 'adapter.answered' }
      : { id: request.id, type: 'adapter.rejected', error: result.error }
  }
  const result = sessions.answerQuestion(request.sessionId, request.requestId, request.answer)
  return result.ok
    ? { id: request.id, type: 'adapter.answered' }
    : { id: request.id, type: 'adapter.rejected', error: result.error }
}
