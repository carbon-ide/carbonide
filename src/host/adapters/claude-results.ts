import type { ToolResult } from '../../shared/adapters'
import { isRecord, type McpToolResult } from '../../shared/mcp-apps'

export type ClaudeToolResult = {
  callId: string
  status: ToolResult
  output?: string
  exitCode?: number
  diff?: string
  result?: McpToolResult
}

type Fields = Record<string, unknown>

function fieldsOf(value: unknown): Fields {
  return value && typeof value === 'object' ? (value as Fields) : {}
}

function contentText(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }
  return content
    .map((block) => fieldsOf(block).text)
    .filter((text): text is string => typeof text === 'string')
    .join('\n')
}

/** Claude reports an edit as patch hunks, and a new file as its whole content. */
function fileDiff(details: Fields): string | undefined {
  const hunks = (Array.isArray(details.structuredPatch) ? details.structuredPatch : []).map(fieldsOf)
  if (hunks.length > 0) {
    return hunks
      .map((hunk) => {
        const lines = Array.isArray(hunk.lines) ? hunk.lines : []
        const header = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`
        return [header, ...lines].join('\n')
      })
      .join('\n')
  }
  if (details.type !== 'create' || typeof details.content !== 'string' || !details.content) {
    return undefined
  }
  const lines = details.content.replace(/\n$/, '').split('\n')
  return [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join('\n')
}

/** Claude names the exit code only in the text of a failed command. */
function exitCode(details: Fields, failed: boolean, output: string): number | undefined {
  if (failed) {
    const code = /^Exit code (\d+)/.exec(output)?.[1]
    return code === undefined ? undefined : Number(code)
  }
  // Some commands, such as a search without matches, succeed for Claude with another code, and then it explains why.
  return typeof details.stdout === 'string' && !details.interrupted && !details.returnCodeInterpretation
    ? 0
    : undefined
}

/** Claude turns images of the server into a form of its own, so only the text and the structured part are passed on. */
function mcpResult(output: string, { structuredContent }: Fields): McpToolResult {
  return {
    content: output ? [{ type: 'text', text: output }] : [],
    ...(isRecord(structuredContent) ? { structuredContent } : {})
  }
}

/** Reads the finished tool calls from a user message, which is where Claude reports them. */
export function toolResults(content: unknown, toolUseResult: unknown, names: Map<string, string>): ClaudeToolResult[] {
  const blocks = (Array.isArray(content) ? content : [])
    .map(fieldsOf)
    .filter((block) => block.type === 'tool_result' && typeof block.tool_use_id === 'string')
  // The details do not say which call they belong to.
  const details = blocks.length === 1 ? fieldsOf(toolUseResult) : {}
  return blocks.map((block) => {
    const callId = String(block.tool_use_id)
    const failed = block.is_error === true
    const output = contentText(block.content)
    const code = names.get(callId) === 'Bash' ? exitCode(details, failed, output) : undefined
    const diff = failed ? undefined : fileDiff(details)
    return {
      callId,
      status: failed ? 'error' : 'completed',
      ...(output ? { output } : {}),
      ...(code === undefined ? {} : { exitCode: code }),
      ...(diff ? { diff } : {}),
      ...(names.get(callId)?.startsWith('mcp__') ? { result: mcpResult(output, details) } : {})
    }
  })
}
