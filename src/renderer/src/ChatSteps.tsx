import type { ReactElement, ReactNode } from 'react'
import type { ChangedLines } from '../../shared/agent-runs'
import type { ChatSubagent, ChatTool } from './chatState'
import { callStatus } from './chatView'
import { isRead, stepOf } from './steps'
import { CheckIcon, CircleIcon, CloseIcon, LoaderIcon } from './ui/icons/Icon'

type Activity = ChatTool | ChatSubagent

export type PlacedCall = { index: number; item: Activity }

const SIGNS: Record<Activity['status'], typeof CheckIcon> = {
  running: LoaderIcon,
  completed: CheckIcon,
  error: CloseIcon,
  stopped: CircleIcon
}

/** Puts files that were read one after the other into one step. Every other call is a step of its own. */
export function stepsOf(calls: PlacedCall[]): PlacedCall[][] {
  const steps: PlacedCall[][] = []
  const joins = (item: Activity): item is ChatTool =>
    item.kind === 'tool' && !item.app && isRead(item) && (item.status === 'running' || item.status === 'completed')
  for (const call of calls) {
    const step = steps.at(-1)
    const last = step?.at(-1)?.item
    if (step && last && joins(last) && joins(call.item) && last.subagentId === call.item.subagentId) {
      step.push(call)
    } else {
      steps.push([call])
    }
  }
  return steps
}

export function StepSign({ status }: { status: Activity['status'] }): ReactElement {
  const Icon = SIGNS[status]
  return <Icon size={12} className={`chat-step__sign chat-step__sign--${status}`} />
}

export function LineCounts({ lines }: { lines: ChangedLines }): ReactElement {
  return (
    <>
      <span className="diff__added">{`+${lines.added}`}</span>{' '}
      <span className="diff__removed">{`-${lines.removed}`}</span>
    </>
  )
}

function StepLine({
  verb,
  object,
  title,
  by,
  children
}: {
  verb: string
  object: string
  title?: string | null
  /** The subagent that did it. */
  by?: string | null
  children?: ReactNode
}): ReactElement {
  return (
    <span className="chat-step">
      <span className="chat-step__text" title={title ?? object}>
        {verb} <span className="chat-step__object">{object}</span>
        {by ? ` by ${by}` : ''}
      </span>{' '}
      <span className="chat-step__result">{children}</span>
    </span>
  )
}

/** One call as a short line. Only what did not go well has its status on screen, and the sign shows the rest. */
export function CallLine({ call, subagent }: { call: Activity; subagent: string | null }): ReactElement {
  const failed = call.status === 'error' || call.status === 'stopped'
  const code = call.kind === 'tool' && Boolean(call.exitCode)
  const status = (
    <span className={failed || code || call.kind === 'subagent' ? `chat-step__status--${call.status}` : 'ui-visually-hidden'}>
      {callStatus(call)}
    </span>
  )
  if (call.kind === 'subagent') {
    return (
      <StepLine verb="Subagent" object={call.text}>
        {status}
      </StepLine>
    )
  }
  const { verb, object, title, lines, result } = stepOf(call)
  return (
    <StepLine verb={verb} object={object} title={title} by={subagent}>
      {lines ? <LineCounts lines={lines} /> : result} {status}
    </StepLine>
  )
}

/** Several files that were read, as one line. */
export function ReadLine({ calls, subagent }: { calls: ChatTool[]; subagent: string | null }): ReactElement {
  const running = calls.find(({ status }) => status === 'running')
  const [first] = calls
  const files = new Set(calls.map(({ target }) => target)).size
  const { verb, object } = stepOf(running ?? first!)
  return (
    <StepLine verb={verb} object={files === 1 ? object : `${files} files`} by={subagent}>
      <span className="ui-visually-hidden">{running ? 'Running' : 'Done'}</span>
    </StepLine>
  )
}
