/**
 * How long each step of stopping an agent may take. Some of these waits contain others, so they are kept together and
 * the longer ones are calculated. stop-times.test.ts checks the limits.
 */

/** Closing the app may take this long at most, also when an agent does not react at all. */
export const CLOSE_LIMIT_MS = 5000
/** How long the agents may take to stop by themselves after the cancel when the app closes. */
export const SHUTDOWN_CANCEL_MS = 1000
/** How long the host then has to kill the processes that are left, and to see that they are gone. */
export const SHUTDOWN_END_MS = 2000
/** How long a host waits before it exits, so its report of what is left arrives. */
export const LEFT_REPORT_MS = 100
/** The time a host may need besides its two steps. */
const HOST_EXIT_MARGIN_MS = 500
/** How long the main process waits for the host to exit before it kills it and its agents. */
export const HOST_STOP_TIMEOUT_MS = SHUTDOWN_CANCEL_MS + SHUTDOWN_END_MS + HOST_EXIT_MARGIN_MS
/** How long the main process then has to kill what a host left behind. */
export const LEFTOVER_END_MS = CLOSE_LIMIT_MS - HOST_STOP_TIMEOUT_MS
/** The same after a crash, before the next host starts. */
export const CRASH_END_MS = 4000

/** How long Claude may take to stop its tools after an interrupt. */
export const CLAUDE_CANCEL_GRACE_MS = 3000
/** The SDK ends Claude's input on close and sends SIGTERM 2 seconds later. This is when SIGKILL follows. */
export const CLAUDE_KILL_AFTER_MS = 4000
export const CODEX_INTERRUPT_GRACE_MS = 5000
/** How long the end of a session then waits for Codex to say if it took the last messages. */
export const CODEX_STEER_GRACE_MS = 2000
/** Codex gets this once after its input ends, and once more after SIGTERM. */
export const CODEX_EXIT_GRACE_MS = 2000
/** How long a harness may take to end by itself after a cancel, and then after SIGTERM. */
export const HARNESS_CANCEL_GRACE_MS = 4000
export const HARNESS_KILL_GRACE_MS = 2000
/**
 * How long a stop waits at most for the list of what the agent has started. Shorter than the wait for SIGKILL of every
 * agent, so SIGTERM still comes first.
 */
export const REMEMBER_WAIT_MS = 1000
/** How long the processes that an agent left behind get between SIGTERM and SIGKILL. */
export const TERM_GRACE_MS = 1000
/** How long a process may take to be gone once it was killed. */
export const EXIT_WAIT_MS = 1000

/** The longest time from a cancel until the process is killed and gone, over all agents. */
export const LONGEST_STOP_MS =
  Math.max(
    CLAUDE_CANCEL_GRACE_MS + CLAUDE_KILL_AFTER_MS,
    CODEX_INTERRUPT_GRACE_MS + CODEX_STEER_GRACE_MS + 2 * CODEX_EXIT_GRACE_MS,
    HARNESS_CANCEL_GRACE_MS + HARNESS_KILL_GRACE_MS
  ) +
  TERM_GRACE_MS +
  EXIT_WAIT_MS
/** How long Stop, Accept, Discard and leaving a project wait for an agent. The rest is for a busy computer. */
export const SESSION_END_TIMEOUT_MS = LONGEST_STOP_MS + 5000
