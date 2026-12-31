import { describe, expect, it } from 'vitest'
import {
  CLAUDE_CANCEL_GRACE_MS,
  CLAUDE_KILL_AFTER_MS,
  CLOSE_LIMIT_MS,
  CODEX_EXIT_GRACE_MS,
  CODEX_INTERRUPT_GRACE_MS,
  CODEX_STEER_GRACE_MS,
  EXIT_WAIT_MS,
  HARNESS_CANCEL_GRACE_MS,
  HARNESS_KILL_GRACE_MS,
  HOST_STOP_TIMEOUT_MS,
  LEFTOVER_END_MS,
  LEFT_REPORT_MS,
  SESSION_END_TIMEOUT_MS,
  SHUTDOWN_CANCEL_MS,
  SHUTDOWN_END_MS,
  TERM_GRACE_MS
} from './stop-times'

describe('the times for stopping an agent', () => {
  it('lets the host kill its agents before the main process gives up on it', () => {
    expect(SHUTDOWN_CANCEL_MS + SHUTDOWN_END_MS + LEFT_REPORT_MS).toBeLessThan(HOST_STOP_TIMEOUT_MS)
    expect(TERM_GRACE_MS).toBeLessThan(SHUTDOWN_END_MS)
  })

  it('leaves the main process time to end the agents of a stuck host, and still closes in about 5 seconds', () => {
    expect(CLOSE_LIMIT_MS).toBeLessThanOrEqual(5000)
    expect(LEFTOVER_END_MS).toBeGreaterThanOrEqual(1000)
    expect(HOST_STOP_TIMEOUT_MS + LEFTOVER_END_MS).toBeLessThanOrEqual(CLOSE_LIMIT_MS)
  })

  it.each([
    ['Claude', CLAUDE_CANCEL_GRACE_MS + CLAUDE_KILL_AFTER_MS],
    ['Codex', CODEX_INTERRUPT_GRACE_MS + CODEX_STEER_GRACE_MS + 2 * CODEX_EXIT_GRACE_MS],
    ['a harness', HARNESS_CANCEL_GRACE_MS + HARNESS_KILL_GRACE_MS]
  ])('waits longer in Stop, Accept and Discard than it takes to kill %s', (_name, untilKilled) => {
    expect(SESSION_END_TIMEOUT_MS).toBeGreaterThan(untilKilled + TERM_GRACE_MS + EXIT_WAIT_MS)
  })
})
