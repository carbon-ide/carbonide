import { IPC_CHANNELS, type ProjectSnapshot } from '../shared/ipc'
import { APP_NAME } from '../shared/shell'
import type { TestStart, TestState } from '../shared/tests'
import { answerWindow, type GetWindow } from './terminal-ipc'
import type { Tests } from './tests'

/** Answers only the page of the window itself, so no page of an agent can start a program. */
export function registerTestsIpc({
  tests,
  getWindow,
  getProject
}: {
  tests: Pick<Tests, 'state' | 'run' | 'stop'>
  getWindow: GetWindow
  getProject: () => Promise<ProjectSnapshot>
}): void {
  const handle = answerWindow(getWindow)
  const problemOf = async (root: string): Promise<string | null> => {
    try {
      return (await getProject()).root === root ? null : 'That project is not open.'
    } catch {
      return `${APP_NAME} could not check which project is open.`
    }
  }
  handle<TestState | null>(IPC_CHANNELS.testsGet, null, async (root) =>
    typeof root === 'string' && root !== '' && (await problemOf(root)) === null ? tests.state(root) : null
  )
  const notStarted: TestStart = { ok: false, error: 'That request to run the tests is not valid.' }
  handle<TestStart>(IPC_CHANNELS.testsRun, notStarted, (root) =>
    typeof root === 'string' && root !== '' ? tests.run(root, () => problemOf(root)) : notStarted
  )
  handle<void>(IPC_CHANNELS.testsStop, undefined, () => tests.stop())
}
