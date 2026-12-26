import type { SDKToolUseMessage } from '@cursor/sdk'
import type { AdapterUsagePause, ToolResult } from '../../shared/adapters'

type Fields = Record<string, unknown>

function fieldsOf(value: unknown): Fields {
  return value && typeof value === 'object' ? (value as Fields) : {}
}

function firstText(fields: Fields, keys: string[]): string {
  return keys.map((key) => fields[key]).find((value): value is string => typeof value === 'string' && value !== '') ?? ''
}

/** The SDK does not type what a tool returns, so anything it does not name is left out. */
export function cursorToolResult(message: Pick<SDKToolUseMessage, 'status' | 'result'>): {
  status: ToolResult
  output?: string
  exitCode?: number
  diff?: string
} {
  const result = fieldsOf(message.result)
  const value = 'value' in result ? fieldsOf(result.value) : result
  const { exitCode } = value
  const failed = message.status === 'error' || result.status === 'error' || (typeof exitCode === 'number' && exitCode !== 0)
  const printed = ['stdout', 'stderr'].map((key) => firstText(value, [key])).filter(Boolean)
  const reported = firstText(value, ['output', 'text', 'message']) || firstText(result, ['error', 'message'])
  const error = firstText(fieldsOf(result.error), ['message'])
  const output = printed.join('\n') || reported || error
  const diff = firstText(value, ['diffString', 'diff'])
  return {
    status: failed ? 'error' : 'completed',
    ...(output ? { output } : {}),
    ...(typeof exitCode === 'number' ? { exitCode } : {}),
    ...(diff ? { diff } : {})
  }
}

/** `@cursor/sdk` 1.7.0 throws a `RateLimitError` for these backend codes. A run that ends with one has only the code. */
const LIMIT_CODES = [
  'api_key_rate_limit',
  'free_user_rate_limit_exceeded',
  'free_user_usage_limit',
  'generic_rate_limit_exceeded',
  'gpt_4_vision_preview_rate_limit',
  'openai_rate_limit_exceeded',
  'pro_user_rate_limit_exceeded',
  'pro_user_usage_limit',
  'rate_limited',
  'rate_limited_changeable',
  'resource_exhausted',
  'usage_limit'
]

export function cursorUsagePause(error: unknown): AdapterUsagePause | null {
  const { name, code, rateLimit } = fieldsOf(error)
  if (name !== 'RateLimitError' && !LIMIT_CODES.includes(String(code).toLowerCase())) {
    return null
  }
  const { reset } = fieldsOf(rateLimit)
  return { resetsAt: typeof reset === 'number' ? reset : null }
}
