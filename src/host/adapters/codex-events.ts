import type {
  AdapterEvent,
  AdapterPlanStep,
  AdapterUsagePause,
  AdapterUsageWindow,
  SubagentStatus
} from '../../shared/adapters'
import { isRecord, type McpToolResult } from '../../shared/mcp-apps'

type CodexChange = {
  path?: string
  kind?: string | { type?: string; move_path?: string | null }
  diff?: string
}

export type CodexItem = {
  id: string
  type: string
  text?: string
  command?: string
  changes?: CodexChange[]
  status?: string
  aggregatedOutput?: string | null
  exitCode?: number | null
  summary?: string[]
  content?: unknown
  result?: { content?: unknown; structuredContent?: unknown } | null
  /** The input of an MCP tool. */
  arguments?: unknown
  error?: { message?: string } | null
  server?: string
  tool?: string
  query?: string
  prompt?: string | null
  receiverThreadIds?: string[]
  agentsStates?: Record<string, { status?: string; message?: string | null } | undefined>
  kind?: string
  agentThreadId?: string
  /** The image an `imageView` looked at. */
  path?: string
  /** The image an `imageGeneration` made. */
  savedPath?: string | null
}

type CodexWindow = { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null }

export type CodexRateLimits = {
  limitId?: string | null
  primary?: CodexWindow | null
  secondary?: CodexWindow | null
}

const AGENT_STATUS: Record<string, SubagentStatus> = {
  pendingInit: 'running',
  running: 'running',
  completed: 'completed',
  errored: 'error',
  notFound: 'error',
  interrupted: 'stopped',
  shutdown: 'stopped'
}

const ACTIVITY_STATUS: Record<string, SubagentStatus> = {
  completed: 'completed',
  interrupted: 'stopped'
}

export function changedPaths(item: CodexItem | undefined): string[] {
  return (item?.changes ?? []).flatMap((change) => (change.path ? [change.path] : []))
}

function subagentEvents(sessionId: string, item: CodexItem): AdapterEvent[] {
  if (item.type === 'subAgentActivity') {
    return item.agentThreadId
      ? [
          {
            type: 'subagent',
            sessionId,
            subagentId: item.agentThreadId,
            status: ACTIVITY_STATUS[item.kind ?? ''] ?? 'running',
            description: null
          }
        ]
      : []
  }
  const agents = new Set([...(item.receiverThreadIds ?? []), ...Object.keys(item.agentsStates ?? {})])
  return [...agents].map((subagentId) => {
    const state = item.agentsStates?.[subagentId]
    return {
      type: 'subagent',
      sessionId,
      subagentId,
      status: AGENT_STATUS[state?.status ?? 'running'] ?? 'running',
      description: state?.message ?? item.prompt ?? null
    }
  })
}

function changeType({ kind }: CodexChange): string | undefined {
  return typeof kind === 'string' ? kind : kind?.type
}

/** Codex gives a new or deleted file as its whole text, and a changed one as a diff. */
function changeBody(change: CodexChange): string {
  const type = changeType(change)
  const sign = type === 'add' ? '+' : type === 'delete' ? '-' : null
  // Only the last line break goes. Spaces at the end of a line are part of the change.
  const text = (change.diff ?? '').replace(/\n$/, '')
  return sign ? text.split('\n').map((line) => `${sign}${line}`).join('\n') : text
}

/** A whole file gets a hunk header, because one of its lines can look like the header of the next file. */
function changeHunk(change: CodexChange): string {
  const type = changeType(change)
  const body = changeBody(change)
  const count = body.split('\n').length
  const header = type === 'add' ? `@@ -0,0 +1,${count} @@\n` : type === 'delete' ? `@@ -1,${count} +0,0 @@\n` : ''
  return header + body
}

function changesDiff(item: CodexItem): string {
  return (item.changes ?? [])
    .flatMap((change) => (change.diff ? [`--- ${change.path ?? 'file'}\n${changeHunk(change)}`] : []))
    .join('\n')
}

const CHANGE_LABELS: Record<string, string | undefined> = { add: 'Create', update: 'Edit', delete: 'Delete' }

/**
 * Everything a file change does, so that two different changes do not read the same. Null when Codex did not say all
 * of it. A path with a line break can look like the text after it, so `ambiguous` says that the text can also fit
 * another change.
 */
export function describeChanges(
  item: CodexItem | undefined
): { deletes: boolean; ambiguous: boolean; text: string } | null {
  const changes = item?.changes ?? []
  const parts: string[] = []
  let ambiguous = false
  for (const change of changes) {
    const { path, kind, diff } = change
    const type = changeType(change)
    const label = CHANGE_LABELS[type ?? '']
    if (!path || !label || typeof diff !== 'string') {
      return null
    }
    const target = typeof kind === 'object' ? kind.move_path : null
    ambiguous ||= path.includes('\n') || Boolean(target?.includes('\n'))
    parts.push(`${label} ${path}${target ? ` and move it to ${target}` : ''}`)
    if (diff) {
      parts.push(changeBody(change))
      if (type !== 'update' && !diff.endsWith('\n')) {
        parts.push('\\ No newline at end of file')
      }
    }
  }
  return changes.length > 0
    ? { deletes: changes.every((change) => changeType(change) === 'delete'), ambiguous, text: parts.join('\n') }
    : null
}

function toolOutput(item: CodexItem): string {
  if (item.aggregatedOutput || item.error?.message) {
    return item.aggregatedOutput || (item.error?.message ?? '')
  }
  const content = Array.isArray(item.result?.content) ? (item.result.content as Array<{ text?: unknown } | null>) : []
  return content.flatMap((block) => (typeof block?.text === 'string' ? [block.text] : [])).join('\n')
}

function mcpResult(result: CodexItem['result']): { result?: McpToolResult } {
  const { content, structuredContent } = result ?? {}
  return Array.isArray(content)
    ? { result: { content, ...(isRecord(structuredContent) ? { structuredContent } : {}) } }
    : {}
}

function toolEnded(sessionId: string, item: CodexItem): AdapterEvent {
  const output = toolOutput(item)
  const diff = changesDiff(item)
  return {
    type: 'tool.ended',
    sessionId,
    callId: item.id,
    status: item.status === 'failed' || item.status === 'declined' ? 'error' : 'completed',
    ...(output ? { output } : {}),
    ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
    ...(diff ? { diff } : {}),
    ...(item.type === 'mcpToolCall' ? mcpResult(item.result) : {})
  }
}

function toolStarted(sessionId: string, item: CodexItem): AdapterEvent | null {
  const call = { type: 'tool', sessionId, callId: item.id } as const
  if (item.type === 'commandExecution') {
    return { ...call, name: 'Run', target: item.command ?? null }
  }
  if (item.type === 'fileChange') {
    return { ...call, name: 'Edit', target: changedPaths(item).join(', ') || null }
  }
  if (item.type === 'mcpToolCall') {
    const { server, tool, arguments: input } = item
    return {
      ...call,
      name: tool ?? 'MCP tool',
      target: server ?? null,
      ...(server && tool ? { mcp: { server, tool, input: isRecord(input) ? input : {} } } : {})
    }
  }
  return item.type === 'webSearch' ? { ...call, name: 'Web search', target: item.query || null } : null
}

/** Text, reasoning, plans, and compaction are reported when they complete. A tool is reported at both ends. */
export function itemEvents(sessionId: string, item: CodexItem, phase: 'started' | 'completed'): AdapterEvent[] {
  if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
    return subagentEvents(sessionId, item)
  }
  const tool = toolStarted(sessionId, item)
  if (phase === 'started') {
    return tool ? [tool] : []
  }
  if (tool) {
    // Codex often knows what it searched for only at the end.
    return item.type === 'webSearch' && item.query
      ? [tool, toolEnded(sessionId, item)]
      : [toolEnded(sessionId, item)]
  }
  if (item.type === 'reasoning') {
    const text = (item.summary ?? []).join('\n\n')
    return text ? [{ type: 'reasoning', sessionId, text }] : []
  }
  if (item.type === 'agentMessage' && item.text) {
    return [{ type: 'text', sessionId, text: item.text }]
  }
  if (item.type === 'plan' && item.text) {
    return [{ type: 'plan', sessionId, explanation: item.text, steps: [] }]
  }
  const image = item.type === 'imageView' ? item.path : item.type === 'imageGeneration' ? item.savedPath : null
  if (image) {
    return [{ type: 'media', sessionId, path: image }]
  }
  return item.type === 'contextCompaction' ? [{ type: 'compacted', sessionId }] : []
}

/**
 * The account has no usage left until every window that is used up has reset. Null when one of them does not say when
 * that is.
 */
export function usagePause(limits: CodexRateLimits): AdapterUsagePause {
  const used = usageWindows(limits).filter((window) => window.usedPercent >= 100)
  const resets = used.flatMap((window) => window.resetsAt ?? [])
  return { resetsAt: resets.length > 0 && resets.length === used.length ? Math.max(...resets) : null }
}

export function planSteps(plan: unknown): AdapterPlanStep[] {
  if (!Array.isArray(plan)) {
    return []
  }
  return (plan as Array<{ step?: string; status?: string }>).map((entry) => ({
    step: entry.step ?? '',
    status:
      entry.status === 'completed' ? 'completed' : entry.status === 'inProgress' ? 'in-progress' : 'pending'
  }))
}

export function usageWindows(limits: CodexRateLimits): AdapterUsageWindow[] {
  return (['primary', 'secondary'] as const).flatMap((label) => {
    const window = limits[label]
    if (typeof window?.usedPercent !== 'number') {
      return []
    }
    return [
      {
        label,
        usedPercent: window.usedPercent,
        windowMinutes: window.windowDurationMins ?? null,
        resetsAt: window.resetsAt ?? null
      }
    ]
  })
}
