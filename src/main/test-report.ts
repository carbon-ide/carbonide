import { realpathSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'
import { projectRelativePath } from '../host/project'
import type { TestCase, TestFile, TestReport, TestStatus } from '../shared/tests'

/** More tests than this are only counted. */
export const MAX_LISTED_TESTS = 10_000
export const MAX_MESSAGE = 4000
const MAX_NAME = 500

type Fields = Record<string, unknown>

const fieldsOf = (value: unknown): Fields => (value && typeof value === 'object' ? (value as Fields) : {})
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '')

/** Text of a program as plain text: without colors, and with only the last state of a line that was written again. */
export function plainText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r+\n/g, '\n')
    .split('\n')
    // Not with a pattern, which takes very long on a long line without a return.
    .map((line) => line.slice(line.lastIndexOf('\r') + 1))
    .join('\n')
    .replace(/[^\P{Cc}\n\t]/gu, '')
}

/**
 * The end of a long output. It starts with a whole line, because the code of a color could be cut in the middle of one,
 * unless most of the end would be lost with the line that is cut.
 */
export function endOfOutput(text: string, length: number): string {
  const end = text.slice(-length)
  const start = end.indexOf('\n') + 1
  return start > length / 2 ? end : end.slice(start)
}

function shorten(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length)}…` : text
}

/** The first line of the file that a stack names. */
function lineIn(message: string, file: string): number | null {
  const [text, path] = [message, file].map((value) => value.replace(/\\/g, '/')) as [string, string]
  for (let at = text.indexOf(path); path !== '' && at >= 0; at = text.indexOf(path, at + 1)) {
    const line = /^:(\d+)/.exec(text.slice(at + path.length, at + path.length + 12))
    if (line) {
      return Number(line[1]) || null
    }
  }
  return null
}

function statusOf(value: unknown): TestStatus {
  return value === 'passed' || value === 'failed' ? value : 'skipped'
}

function readCase(value: unknown, file: string): TestCase {
  const test = fieldsOf(value)
  const groups = Array.isArray(test.ancestorTitles) ? test.ancestorTitles : []
  const name = [...groups, test.title].map(textOf).filter(Boolean).join(' › ') || textOf(test.fullName) || 'Test without a name'
  const status = statusOf(test.status)
  const shown = { name: shorten(plainText(name), MAX_NAME), status }
  if (status !== 'failed') {
    return { ...shown, message: null, line: null }
  }
  const messages = Array.isArray(test.failureMessages) ? test.failureMessages : []
  const message = plainText(messages.map(textOf).filter(Boolean).join('\n\n')).trim()
  const line = fieldsOf(test.location).line
  return {
    ...shown,
    message: shorten(message || 'The runner gave no reason.', MAX_MESSAGE),
    line: lineIn(message, file) ?? (Number.isSafeInteger(line) && (line as number) > 0 ? (line as number) : null)
  }
}

function realRoot(root: string): string {
  try {
    return realpathSync(root)
  } catch {
    return root
  }
}

const hasFailure = ({ failed, problem }: TestFile): boolean => failed > 0 || problem !== null

/** Reads the JSON that Vitest and Jest write, which has the same form for both. Null when it is something else. */
export function readReport(text: string, root: string): TestReport | null {
  let results: unknown
  try {
    results = fieldsOf(JSON.parse(text)).testResults
  } catch {
    return null
  }
  if (!Array.isArray(results)) {
    return null
  }
  const roots = [root, realRoot(root)]
  const files: TestFile[] = []
  for (const value of results) {
    const result = fieldsOf(value)
    const name = textOf(result.name)
    if (name === '' || !Array.isArray(result.assertionResults)) {
      return null
    }
    const tests = result.assertionResults.map((test) => readCase(test, name))
    const count = (status: TestStatus): number => tests.filter((test) => test.status === status).length
    const inside = roots.map((from) => projectRelativePath(from, name)).find((path) => path)
    const failed = count('failed')
    const message = plainText(textOf(result.message)).trim()
    files.push({
      path: inside ?? name,
      inProject: inside !== undefined,
      passed: count('passed'),
      failed,
      skipped: count('skipped'),
      tests,
      // With a failed test, the message only repeats what the test says.
      problem:
        result.status === 'failed' && failed === 0
          ? { message: shorten(message || 'The file could not be run.', MAX_MESSAGE), line: lineIn(message, name) }
          : null
    })
  }
  const sum = (count: (file: TestFile) => number): number => files.reduce((total, file) => total + count(file), 0)
  files.sort((a, b) => Number(hasFailure(b)) - Number(hasFailure(a)) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  let room = MAX_LISTED_TESTS
  const take = (tests: TestCase[]): TestCase[] => {
    const taken = tests.slice(0, room)
    room -= taken.length
    return taken
  }
  // The failures of all files first, so that they are never the ones that are left out while others are listed.
  const failures = files.map(({ tests }) => take(tests.filter(({ status }) => status === 'failed')))
  let unlisted = 0
  const listed = files.map((file, index) => {
    const tests = [...failures[index]!, ...take(file.tests.filter(({ status }) => status !== 'failed'))]
    unlisted += file.tests.length - tests.length
    return { ...file, tests }
  })
  return {
    passed: sum(({ passed }) => passed),
    failed: sum(({ failed }) => failed),
    skipped: sum(({ skipped }) => skipped),
    brokenFiles: files.filter(({ failed, problem }) => failed === 0 && problem !== null).length,
    files: listed,
    unlisted
  }
}
