import { useId, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { isTestRunning, type TestCase, type TestFile, type TestRun } from '../../../shared/tests'
import type { ContextChip } from '../../../shared/threads'
import { testChip, testOutputChip } from '../draft'
import { Button } from '../ui'
import { CaretDownIcon, CaretRightIcon, CheckIcon, CircleIcon, CloseIcon, PlayIcon, StopIcon } from '../ui/icons/Icon'
import type { ProjectTests } from './useTests'

type Actions = {
  /** Opens a file of the project, at a line when it is known. */
  onOpen: (path: string, line: number | null) => void
  /** Attaches something to the next chat message. Without it there is no chat to attach it to. */
  onAddToChat?: (chip: ContextChip) => void
}

function countsText({ passed, failed, skipped }: { passed: number; failed: number; skipped: number }): string {
  const parts = [failed > 0 && `${failed} failed`, passed > 0 && `${passed} passed`, skipped > 0 && `${skipped} skipped`]
  return parts.filter(Boolean).join(', ') || 'no tests'
}

function summaryOf(run: TestRun): string {
  const { status, report } = run
  if (isTestRunning(run)) {
    return status === 'stopping' ? 'Stopping the tests' : 'Running the tests'
  }
  const broken = report?.brokenFiles ?? 0
  const results = report
    ? [countsText(report), broken > 0 && `${broken} ${broken === 1 ? 'file' : 'files'} could not run`].filter(Boolean).join(', ')
    : null
  if (status === 'stopped') {
    return results ? `The tests were stopped: ${results}` : 'The tests were stopped'
  }
  return results ?? (status === 'passed' ? 'The tests passed' : 'The tests failed')
}

function changedText([first, ...others]: string[]): string {
  const more = others.length === 0 ? '' : ` and ${others.length} more`
  return `Files changed since this run started: ${first}${more}. Run the tests again for new results.`
}

const STATUS_ICONS = { passed: CheckIcon, failed: CloseIcon, skipped: CircleIcon }

function Failure({
  file,
  name,
  message,
  line,
  onOpen,
  onAddToChat
}: Actions & { file: TestFile; name: string; message: string; line: number | null }): ReactElement {
  return (
    <>
      <div className="tests-panel__failure">
        {file.inProject ? (
          <button
            type="button"
            className="tests-panel__open"
            title={line === null ? `Open ${file.path}` : `Open ${file.path} at line ${line}`}
            onClick={() => onOpen(file.path, line)}
          >
            {name}
            {line === null ? null : <span className="tests-panel__weak"> line {line}</span>}
          </button>
        ) : (
          <span className="tests-panel__name">{name}</span>
        )}
        {onAddToChat ? (
          <Button
            size="small"
            kind="ghost"
            aria-label={`Add to chat: ${name}`}
            onClick={() => onAddToChat(testChip(file.path, name, message, line))}
          >
            Add to chat
          </Button>
        ) : null}
      </div>
      <pre className="tests-panel__message">{message}</pre>
    </>
  )
}

function CaseRow({ test, ...rest }: Actions & { file: TestFile; test: TestCase }): ReactElement {
  const { name, status, message, line } = test
  const Icon = STATUS_ICONS[status]
  return (
    <li className={`tests-panel__case tests-panel__case--${status}`}>
      <Icon size={12} />
      <span className="ui-visually-hidden">{status}: </span>
      <div className="tests-panel__case-body">
        {message === null ? <span className="tests-panel__name">{name}</span> : <Failure name={name} message={message} line={line} {...rest} />}
      </div>
    </li>
  )
}

function FileGroup({ file, ...actions }: Actions & { file: TestFile }): ReactElement {
  const { path, problem, tests } = file
  /** What the person chose. Until then, a file with a failure is open. */
  const [chosen, setChosen] = useState<boolean | null>(null)
  const isOpen = chosen ?? (file.failed > 0 || problem !== null)
  const listId = useId()
  const Caret = isOpen ? CaretDownIcon : CaretRightIcon
  return (
    <li>
      <button
        type="button"
        className="tests-panel__file"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listId : undefined}
        onClick={() => setChosen(!isOpen)}
      >
        <Caret size={12} />
        <span className="tests-panel__path">{path}</span>
        <span className={file.failed > 0 || problem ? 'tests-panel__failed' : 'tests-panel__weak'}>
          {problem && tests.length === 0 ? 'could not run' : countsText(file)}
        </span>
      </button>
      {isOpen ? (
        <ul id={listId} aria-label={`Tests of ${path}`}>
          {problem ? (
            <li className="tests-panel__case tests-panel__case--failed">
              <CloseIcon size={12} />
              <div className="tests-panel__case-body">
                <Failure file={file} name="The file failed" message={problem.message} line={problem.line} {...actions} />
              </div>
            </li>
          ) : null}
          {tests.map((test, index) => (
            <CaseRow key={index} file={file} test={test} {...actions} />
          ))}
        </ul>
      ) : null}
    </li>
  )
}

function Output({ run }: { run: TestRun }): ReactElement {
  const box = useRef<HTMLPreElement>(null)
  /** It follows new output until the person scrolls up. */
  const follows = useRef(true)
  useLayoutEffect(() => {
    if (box.current && follows.current) {
      box.current.scrollTop = box.current.scrollHeight
    }
  }, [run.output])
  return (
    <>
      {run.outputCut ? <p className="tests-panel__weak">The output is long, so only its end is shown.</p> : null}
      <pre
        ref={box}
        className="tests-panel__output"
        role="region"
        aria-label="Output of the tests"
        tabIndex={0}
        onScroll={({ currentTarget: { scrollTop, scrollHeight, clientHeight } }) => {
          follows.current = scrollTop + clientHeight >= scrollHeight - 4
        }}
      >
        {run.output || (isTestRunning(run) ? 'No output yet.' : 'The script wrote nothing.')}
      </pre>
    </>
  )
}

/** The results of the project's tests, with the button that runs them. */
export function TestsPanel({ tests, ...actions }: Actions & { tests: ProjectTests }): ReactElement {
  const { root, unavailable, run, starting, problem, start, stop } = tests
  const [showsOutput, setShowsOutput] = useState(false)
  const isRunning = isTestRunning(run)
  const isStarting = starting && !isRunning
  if (root === null || (unavailable !== null && run === null)) {
    return <p className="tests-panel__empty">{unavailable ?? 'Open a project to run its tests.'}</p>
  }
  const report = isRunning ? null : (run?.report ?? null)
  const { onAddToChat } = actions
  return (
    <div className="tests-panel">
      <div className="tests-panel__bar">
        {/* One button, so it keeps the focus when the tests start and end. */}
        <Button
          size="small"
          kind="secondary"
          disabled={run?.status === 'stopping' || (!isRunning && unavailable !== null)}
          onClick={isRunning ? stop : start}
        >
          {isRunning ? <StopIcon size={12} /> : <PlayIcon size={12} />}
          {isRunning ? 'Stop' : 'Run tests'}
        </Button>
        <span role="status" className={run?.status === 'failed' && !isStarting ? 'tests-panel__failed' : undefined}>
          {isStarting ? 'Starting the tests' : run ? summaryOf(run) : 'The tests have not run yet.'}
        </span>
        {report ? (
          <Button size="small" kind="ghost" aria-pressed={showsOutput} onClick={() => setShowsOutput(!showsOutput)}>
            Show output
          </Button>
        ) : run?.status === 'failed' && run.output && onAddToChat ? (
          <Button size="small" kind="ghost" onClick={() => onAddToChat(testOutputChip(run.output))}>
            Add output to chat
          </Button>
        ) : null}
      </div>
      {problem ? (
        <p role="alert" className="tests-panel__note tests-panel__failed">
          {problem}
        </p>
      ) : null}
      {unavailable !== null ? <p className="tests-panel__note">{unavailable}</p> : null}
      {run && run.changed.length > 0 ? <p className="tests-panel__note tests-panel__old">{changedText(run.changed)}</p> : null}
      {run?.note ? <p className="tests-panel__note">{run.note}</p> : null}
      {run && (!report || showsOutput) ? <Output run={run} /> : null}
      {report && !showsOutput ? (
        <div className="tests-panel__results">
          <ul aria-label="Test files">
            {report.files.map((file, index) => (
              // One file can be there twice, once for each project of the runner.
              <FileGroup key={`${file.path} ${index}`} file={file} {...actions} />
            ))}
          </ul>
          {report.unlisted > 0 ? (
            <p className="tests-panel__weak">{report.unlisted.toLocaleString('en-US')} more tests are counted but not listed.</p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
