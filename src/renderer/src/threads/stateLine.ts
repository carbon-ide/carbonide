import type { AgentRunSnapshot } from '../../../shared/ipc'
import { isDraft, type Thread } from '../../../shared/threads'
import { stepText } from '../steps'
import { dotOf, statusOf, type ThreadsState } from './manager'
import { canResumeAtReset, sideName } from './model'

/** The sign in front of a thread in the list. Null when its line says nothing that the user has to look for. */
export type ThreadMark = 'needs-you' | 'working' | 'new' | 'accepted' | 'discarded' | 'snoozed'

export type StateLine = { text: string; mark: ThreadMark | null }

function dayStart(time: number): number {
  return new Date(time).setHours(0, 0, 0, 0)
}

/** "today", "yesterday", "tomorrow", "Monday" for a day of the week around now, or "26 December". */
export function dayText(time: number, now: number): string {
  // A day with a clock change does not have 24 hours.
  const days = Math.round((dayStart(time) - dayStart(now)) / (24 * 60 * 60 * 1000))
  if (Math.abs(days) <= 1) {
    return ['yesterday', 'today', 'tomorrow'][days + 1] ?? 'today'
  }
  const date = new Date(time)
  if (Math.abs(days) < 7) {
    return date.toLocaleDateString('en-GB', { weekday: 'long' })
  }
  const isThisYear = date.getFullYear() === new Date(now).getFullYear()
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', ...(isThisYear ? {} : { year: 'numeric' }) })
}

function momentText(time: number, now: number): string {
  return `${dayText(time, now)} at ${new Date(time).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
}

/** What a thread that rests says about its last turn. */
function restLine(state: ThreadsState, thread: Thread, runs: AgentRunSnapshot[], now: number): StateLine {
  const { limit, review } = thread
  if (limit) {
    const resumes = limit.resume && limit.resetsAt !== null && canResumeAtReset(thread)
    return {
      text: resumes ? `Resumes ${momentText(limit.resetsAt ?? now, now)}` : 'Usage limit reached',
      mark: resumes ? 'snoozed' : 'needs-you'
    }
  }
  const run = runs.find((entry) => entry.id === thread.runId && entry.status === 'review' && !entry.settled)
  const files = run?.changes.length ?? 0
  if (files > 0) {
    return { text: `${files} ${files === 1 ? 'file' : 'files'} to review`, mark: 'needs-you' }
  }
  if (thread.unread) {
    return { text: 'Unread result', mark: 'new' }
  }
  if (review) {
    const { result, at } = review
    return { text: `${result === 'accepted' ? 'Accepted' : 'Discarded'} ${dayText(at, now)}`, mark: result }
  }
  if (thread.archivedAt !== null) {
    return { text: `Archived ${dayText(thread.archivedAt, now)}`, mark: null }
  }
  const outcome = state.live[thread.id]?.outcome
  const end = outcome === 'error' ? 'Failed' : outcome === 'cancelled' ? 'Stopped' : 'Finished'
  return { text: `${end} ${dayText(thread.activeAt, now)}`, mark: null }
}

function workLine(state: ThreadsState, thread: Thread): string {
  const step = thread.items.findLast((item) => item.kind === 'tool' && item.status === 'running')
  return step?.kind === 'tool' ? stepText(step) : 'Working'
}

/** The one line that the list has about a thread. What needs the user goes first, then what is at work. */
export function stateLine(state: ThreadsState, thread: Thread, runs: AgentRunSnapshot[], now: number): StateLine {
  const status = statusOf(state, thread)
  if (status === 'approval' || status === 'input') {
    return { text: 'Needs your answer', mark: 'needs-you' }
  }
  // The dot of the thread also speaks for the threads that belong to it.
  const dot = dotOf(state, thread)
  if (dot === 'needs-you') {
    const side = state.threads.find(
      (entry) => entry.parentId === thread.id && ['approval', 'input'].includes(statusOf(state, entry))
    )
    return { text: `${side ? sideName(side) : 'Child thread'} needs your answer`, mark: 'needs-you' }
  }
  if (status === 'working') {
    return { text: workLine(state, thread), mark: 'working' }
  }
  if (dot === 'working') {
    const side = state.threads.find((entry) => entry.parentId === thread.id && statusOf(state, entry) === 'working')
    return { text: `${side ? sideName(side) : 'Child thread'} is working`, mark: 'working' }
  }
  if (thread.snoozedUntil !== null) {
    return { text: `Back ${momentText(thread.snoozedUntil, now)}`, mark: 'snoozed' }
  }
  return isDraft(thread) ? { text: 'Draft', mark: null } : restLine(state, thread, runs, now)
}
