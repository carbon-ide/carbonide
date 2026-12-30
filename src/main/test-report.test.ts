import { describe, expect, it } from 'vitest'
import { endOfOutput, MAX_LISTED_TESTS, MAX_MESSAGE, plainText, readReport } from './test-report'

const ROOT = '/work/shop'
const test = (title: string, status: string, fields: object = {}): object => ({
  ancestorTitles: ['cart'],
  title,
  status,
  failureMessages: [],
  ...fields
})
const report = (...testResults: object[]): string => JSON.stringify({ testResults })

describe('the results of Vitest and Jest', () => {
  it('lists the tests by file, with failures first', () => {
    const stack = `\u001b[31mAssertionError\u001b[39m: expected 3 to be 4\n    at ${ROOT}/lib/sum.ts:9:1\n    at ${ROOT}/lib/sum.test.ts:12:20`
    const result = readReport(
      report(
        { name: `${ROOT}/a.test.ts`, status: 'passed', message: '', assertionResults: [test('adds', 'passed')] },
        {
          name: `${ROOT}/lib/sum.test.ts`,
          status: 'failed',
          message: 'a long summary of Jest',
          assertionResults: [
            test('waits', 'pending'),
            test('is planned', 'todo'),
            test('sums', 'failed', { failureMessages: [stack], location: { line: 10, column: 3 } })
          ]
        }
      ),
      ROOT
    )
    expect(result).toMatchObject({ passed: 1, failed: 1, skipped: 2, brokenFiles: 0, unlisted: 0 })
    expect(result?.files.map(({ path }) => path)).toEqual(['lib/sum.test.ts', 'a.test.ts'])
    expect(result?.files[0]).toMatchObject({ inProject: true, problem: null })
    expect(result?.files[0]?.tests[0]).toEqual({
      name: 'cart › sums',
      status: 'failed',
      message: `AssertionError: expected 3 to be 4\n    at ${ROOT}/lib/sum.ts:9:1\n    at ${ROOT}/lib/sum.test.ts:12:20`,
      line: 12
    })
  })

  it('uses the line of the test when no stack names the file, and finds paths of Windows', () => {
    const lineOf = (name: string, message: string, fields: object = {}): unknown =>
      readReport(report({ name, assertionResults: [test('x', 'failed', { failureMessages: [message], ...fields })] }), ROOT)
        ?.files[0]?.tests[0]?.line
    expect(lineOf(`${ROOT}/a.test.ts`, 'Timeout', { location: { line: 7, column: 1 } })).toBe(7)
    expect(lineOf(`${ROOT}/a.test.ts`, 'Timeout')).toBeNull()
    expect(lineOf(`${ROOT}/a.test.ts`, `at ${ROOT}/a.test.tsx:4:1`)).toBeNull()
    expect(lineOf('C:/shop/a.test.ts', 'at C:\\shop\\a.test.ts:31:5')).toBe(31)
  })

  it('shows a file that could not be run, and one outside of the project', () => {
    const result = readReport(
      report(
        { name: `${ROOT}/a.test.ts`, status: 'failed', message: `Cannot find module\n at ${ROOT}/a.test.ts:2:1`, assertionResults: [] },
        { name: '/work/shared/b.test.ts', status: 'passed', message: '', assertionResults: [test('x', 'passed')] }
      ),
      ROOT
    )
    expect(result).toMatchObject({ passed: 1, failed: 0, brokenFiles: 1 })
    expect(result?.files).toMatchObject([
      { path: 'a.test.ts', problem: { line: 2 } },
      { path: '/work/shared/b.test.ts', inProject: false }
    ])
  })

  it('limits long messages and long lists, but counts everything', () => {
    const many = Array.from({ length: MAX_LISTED_TESTS + 5 }, (_, index) => test(`t${index}`, 'passed'))
    const failed = test('last', 'failed', { failureMessages: ['x'.repeat(MAX_MESSAGE * 2)] })
    const result = readReport(report({ name: `${ROOT}/a.test.ts`, assertionResults: [...many, failed] }), ROOT)
    expect(result).toMatchObject({ passed: MAX_LISTED_TESTS + 5, failed: 1, unlisted: 6 })
    expect(result?.files[0]?.tests[0]?.message).toHaveLength(MAX_MESSAGE + 1)
  })

  it('lists the failures of all files before any other test', () => {
    const many = Array.from({ length: MAX_LISTED_TESTS }, (_, index) => test(`t${index}`, 'passed'))
    const result = readReport(
      report(
        { name: `${ROOT}/a.test.ts`, assertionResults: [...many, test('first', 'failed')] },
        { name: `${ROOT}/b.test.ts`, assertionResults: [test('other', 'passed'), test('second', 'failed')] }
      ),
      ROOT
    )
    expect(result).toMatchObject({ failed: 2, unlisted: 3 })
    expect(result?.files[0]?.tests).toHaveLength(MAX_LISTED_TESTS - 1)
    expect(result?.files[1]?.tests.map(({ name }) => name)).toEqual(['cart › second'])
  })

  it.each([
    '',
    '{"testResults": [',
    'null',
    '[]',
    '{}',
    '{"testResults": 3}',
    '{"testResults": [null]}',
    '{"testResults": [{"name": "/a"}]}',
    '{"testResults": [{"assertionResults": []}]}'
  ])('refuses the broken results %s', (text) => {
    expect(readReport(text, ROOT)).toBeNull()
  })

  it('reads tests with missing fields', () => {
    const result = readReport(report({ name: `${ROOT}/a.test.ts`, assertionResults: [null, { status: 'failed' }] }), ROOT)
    expect(result).toMatchObject({ failed: 1, skipped: 1 })
    expect(result?.files[0]?.tests[0]).toEqual({
      name: 'Test without a name',
      status: 'failed',
      message: 'The runner gave no reason.',
      line: null
    })
  })
})

it('turns the output of a program into plain text', () => {
  expect(plainText('\u001b[32mok\u001b[0m\r\n10%\r50%\r100%\n\u0007a\tb')).toBe('ok\n100%\na\tb')
})

it('keeps the end of an output from the start of a line, but never loses a long last line', () => {
  expect(endOfOutput('one\ntwo\nthree\nfour\n', 13)).toBe('three\nfour\n')
  expect(endOfOutput(`${'x'.repeat(30)}\n`, 10)).toBe(`${'x'.repeat(9)}\n`)
  expect(endOfOutput(`${'x'.repeat(30)}\nok`, 10)).toBe(`${'x'.repeat(7)}\nok`)
  expect(endOfOutput('x'.repeat(30), 10)).toBe('x'.repeat(10))
})

it('is quick with a very long line', () => {
  const line = 'x'.repeat(400_000)
  const start = performance.now()
  expect(plainText(`${line}\nold\rnew`) === `${line}\nnew`).toBe(true)
  expect(performance.now() - start).toBeLessThan(2000)
})
