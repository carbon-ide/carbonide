import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CarbonideApi, ProjectChangedEvent } from '../../../shared/ipc'
import { NO_TEST_SCRIPT } from '../../../shared/tests'
import type { ContextChip } from '../../../shared/threads'
import { REPORT, stubTestsApi, testRun } from './tests.fixtures'
import { TestsPanel } from './TestsPanel'
import { testsMark, useTests } from './useTests'

const ROOT = '/work/shop'
let stub: ReturnType<typeof stubTestsApi>
let filesChanged: (event: ProjectChangedEvent) => void
const onOpen = vi.fn()
const onAddToChat = vi.fn<(chip: ContextChip) => void>()

function Panel({ api, root }: { api: CarbonideApi; root: string | null }): ReactElement {
  return <TestsPanel tests={useTests(api, root)} onOpen={onOpen} onAddToChat={onAddToChat} />
}

async function show(unavailable: string | null = null, root: string | null = ROOT) {
  stub = stubTestsApi(unavailable)
  const api = {
    tests: stub.api,
    project: {
      onChanged: (listener: typeof filesChanged) => {
        filesChanged = listener
        return () => undefined
      }
    }
  } as unknown as CarbonideApi
  const view = render(<Panel api={api} root={root} />)
  await act(async () => undefined)
  return { user: userEvent.setup(), open: (next: string) => act(async () => view.rerender(<Panel api={api} root={next} />)) }
}

beforeEach(() => vi.clearAllMocks())

describe('the tests tab', () => {
  it('says in one line that there is no test script, until there is one', async () => {
    await show(NO_TEST_SCRIPT)
    expect(screen.getByText(NO_TEST_SCRIPT)).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()

    stub.api.get.mockResolvedValue({ root: ROOT, unavailable: null, run: null })
    await act(async () => filesChanged({ root: ROOT, paths: [`${ROOT}/package.json`] }))
    expect(screen.getByRole('button', { name: 'Run tests' })).toBeEnabled()
  })

  it('needs a project', async () => {
    await show(null, null)
    expect(screen.getByText('Open a project to run its tests.')).toBeInTheDocument()
    expect(stub.api.get).not.toHaveBeenCalled()
  })

  it('runs and stops the tests, and shows their output meanwhile', async () => {
    const { user } = await show()
    expect(stub.api.run).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Run tests' }))
    expect(stub.api.run).toHaveBeenCalledExactlyOnceWith(ROOT)

    stub.emit(ROOT, testRun({ output: 'checking', outputCut: true }))
    expect(screen.getByRole('status')).toHaveTextContent('Running the tests')
    expect(screen.getByRole('region', { name: 'Output of the tests' })).toHaveTextContent('checking')
    expect(screen.getByText('The output is long, so only its end is shown.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Stop' }))
    expect(stub.api.stop).toHaveBeenCalledOnce()
    stub.emit(ROOT, testRun({ status: 'stopping' }))
    expect(screen.getByRole('button', { name: 'Stop' })).toBeDisabled()
    stub.emit(ROOT, testRun({ status: 'stopped' }))
    expect(screen.getByRole('status')).toHaveTextContent('The tests were stopped')
    expect(screen.getByRole('button', { name: 'Run tests' })).toBeEnabled()
  })

  it('says why the tests did not start', async () => {
    const { user } = await show()
    stub.api.run.mockResolvedValue({ ok: false, error: 'That project is not open.' })
    await user.click(screen.getByRole('button', { name: 'Run tests' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That project is not open.')
  })

  it('says that the tests start while they wait, and asks for them once', async () => {
    const { user } = await show()
    let answer: (start: { ok: true }) => void = () => undefined
    stub.api.run.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const button = screen.getByRole('button', { name: 'Run tests' })
    await user.click(button)
    expect(screen.getByRole('status')).toHaveTextContent('Starting the tests')
    await user.click(button)
    expect(stub.api.run).toHaveBeenCalledOnce()
    expect(button).toHaveFocus()

    stub.emit(ROOT, testRun())
    expect(screen.getByRole('status')).toHaveTextContent('Running the tests')
    await act(async () => answer({ ok: true }))
    stub.emit(ROOT, testRun({ status: 'passed' }))
    expect(screen.getByRole('status')).toHaveTextContent('The tests passed')
    await user.click(button)
    expect(stub.api.run).toHaveBeenCalledTimes(2)
  })

  it('lists the results by file, opens a failure and attaches it only when asked', async () => {
    const { user } = await show()
    stub.emit(ROOT, testRun({ status: 'failed', runner: 'jest', report: REPORT, output: 'the output' }))
    expect(screen.getByRole('status')).toHaveTextContent('1 failed, 10 passed, 1 skipped')
    const failed = within(screen.getByRole('list', { name: 'Tests of lib/greet.test.ts' }))
    expect(failed.getByText("expected 'Hi' to be 'Hello'")).toBeInTheDocument()
    expect(failed.getByText('greet › waits')).toBeInTheDocument()

    // A file that passed is closed until the person opens it.
    expect(screen.queryByText('page › part 1')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /app\/page\.test\.tsx/ }))
    expect(screen.getByText('page › part 1')).toBeInTheDocument()

    await user.click(failed.getByRole('button', { name: /^greet › says hello/ }))
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('lib/greet.test.ts', 14)
    expect(onAddToChat).not.toHaveBeenCalled()
    await user.click(failed.getByRole('button', { name: /^Add to chat/ }))
    expect(onAddToChat.mock.calls[0]?.[0].text).toBe(
      "I ran the tests of my project, and this failed in lib/greet.test.ts, line 14:\n> greet › says hello\n> expected 'Hi' to be 'Hello'"
    )

    await user.click(screen.getByRole('button', { name: 'Show output' }))
    expect(screen.getByRole('region', { name: 'Output of the tests' })).toHaveTextContent('the output')
  })

  it('shows a file that could not run, and does not open one outside of the project', async () => {
    await show()
    const files = [
      {
        path: '/work/shared/a.test.ts',
        inProject: false,
        passed: 0,
        failed: 0,
        skipped: 0,
        tests: [],
        problem: { message: 'Cannot find module', line: 2 }
      }
    ]
    const report = { passed: 0, failed: 0, skipped: 0, brokenFiles: 1, unlisted: 1200, files }
    stub.emit(ROOT, testRun({ status: 'failed', runner: 'vitest', report }))
    expect(screen.getByRole('status')).toHaveTextContent('no tests, 1 file could not run')
    expect(screen.getByText('Cannot find module')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^The file failed/ })).not.toBeInTheDocument()
    expect(screen.getByText('1,200 more tests are counted but not listed.')).toBeInTheDocument()
  })

  it('shows the output of another runner and whether it passed', async () => {
    const { user } = await show()
    stub.emit(ROOT, testRun({ status: 'passed', output: 'all fine' }))
    expect(screen.getByRole('status')).toHaveTextContent('The tests passed')
    expect(screen.getByText('all fine')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add output to chat' })).not.toBeInTheDocument()

    stub.emit(ROOT, testRun({ status: 'failed', output: 'not fine', note: 'The script ended with code 3.' }))
    expect(screen.getByRole('status')).toHaveTextContent('The tests failed')
    expect(screen.getByText('The script ended with code 3.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add output to chat' }))
    expect(onAddToChat.mock.calls[0]?.[0].text).toContain('> not fine')
  })

  it('says when files changed since the run', async () => {
    await show()
    stub.emit(ROOT, testRun({ status: 'passed', changed: ['lib/a.ts', 'lib/b.ts'] }))
    expect(screen.getByText(/^Files changed since this run started: lib\/a\.ts and 1 more\./)).toBeInTheDocument()
  })

  it('keeps the results of one project out of another', async () => {
    const { open } = await show()
    stub.emit(ROOT, testRun({ status: 'passed', output: 'all fine' }))
    await open('/work/other')
    expect(screen.getByRole('status')).toHaveTextContent('The tests have not run yet.')
    stub.emit(ROOT, testRun({ status: 'failed' }))
    expect(screen.getByRole('status')).toHaveTextContent('The tests have not run yet.')
  })
})

it('marks the tab with the count and what failed', () => {
  expect(testsMark(null)).toEqual({ count: null, alert: null })
  expect(testsMark(testRun())).toEqual({ count: null, alert: null })
  expect(testsMark(testRun({ status: 'failed', report: REPORT }))).toEqual({ count: 12, alert: '1 failed' })
  expect(testsMark(testRun({ status: 'failed' }))).toEqual({ count: null, alert: 'failed' })
  expect(testsMark(testRun({ status: 'passed', report: { ...REPORT, passed: 12, failed: 0, skipped: 0 } }))).toEqual({
    count: 12,
    alert: null
  })
})
