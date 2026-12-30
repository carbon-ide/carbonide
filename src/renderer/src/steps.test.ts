import { describe, expect, it } from 'vitest'
import { CUT_DIFF_NOTE, CUT_OUTPUT_NOTE, MAX_TOOL_TEXT } from '../../shared/adapters'
import type { ChatTool } from './chatState'
import { diffLines, stepOf, stepText } from './steps'

const call = (fields: Partial<ChatTool>): ChatTool => ({
  kind: 'tool',
  callId: 'c',
  name: 'Bash',
  target: null,
  subagentId: null,
  status: 'completed',
  output: '',
  exitCode: null,
  diff: null,
  ...fields
})

describe('a step of the agent', () => {
  it.each([
    ['Read', '/runs/a/app/page.tsx', 'Read page.tsx'],
    ['Edit', 'lib/greet.ts', 'Edited greet.ts'],
    ['Edit', 'a.ts, lib/b.ts', 'Edited 2 files'],
    ['Write', 'C:\\one\\new.ts', 'Wrote new.ts'],
    ['delete', 'old.ts', 'Deleted old.ts'],
    ['shell', 'npm test', 'Ran npm test'],
    ['Bash', 'npm test\nnpm run build', 'Ran npm test …'],
    ['Grep', 'date', 'Searched "date"'],
    ['Web search', 'next 16', 'Searched "next 16"'],
    ['Read', null, 'Read a file'],
    ['mcp__linear__get_issue', 'CAR-1', 'Used get_issue of linear'],
    // The server can be `team` or `team__tracker`.
    ['mcp__team__tracker__get_issue', null, 'Used mcp__team__tracker__get_issue'],
    ['mcp__team___get_issue', null, 'Used mcp__team___get_issue'],
    ['Read', '/tmp/notes, final.md', 'Read notes, final.md'],
    ['get_issue', 'linear', 'Used get_issue linear']
  ])('is a short line (%s %s)', (name, target, text) => {
    expect(stepText(call({ name, target }))).toBe(text)
  })

  it('says what runs now, and does not claim what a failed call did not do', () => {
    expect(stepText(call({ target: 'npm test', status: 'running' }))).toBe('Running npm test')
    expect(stepText(call({ name: 'Edit', target: 'a.ts', status: 'error' }))).toBe('Edit a.ts')
    expect(stepText(call({ target: 'npm test', status: 'error', exitCode: 1 }))).toBe('Ran npm test')
  })

  it('keeps the whole target when the line has only a part of it', () => {
    expect(stepOf(call({ name: 'Read', target: '/runs/a/app/page.tsx' })).title).toBe('/runs/a/app/page.tsx')
    expect(stepOf(call({ target: 'npm test' })).title).toBeNull()
  })

  it.each([
    [' Test Files  2 passed (2)\n      Tests  12 passed (12)\n', '12 passed'],
    ['\u001b[2m      Tests \u001b[22m \u001b[31m1 failed\u001b[39m | \u001b[32m11 passed\u001b[39m (12)', '1 failed, 11 passed'],
    ['Tests:       1 failed, 11 passed, 12 total', '1 failed, 11 passed'],
    ['===== 3 passed, 1 warning in 0.12s =====', '3 passed'],
    ['=== 3 passed, 2 errors in 0.40s ===', '2 errors, 3 passed'],
    ['=== 1 failed, 3 passed, 1 error in 0.40s ===', '1 failed, 1 error, 3 passed'],
    ['=== 1 error in 0.40s ===', '1 error'],
    // A file did not load, so the tests in it are not counted.
    [' Test Files  1 failed | 1 passed (2)\n      Tests  3 passed (3)', null],
    ['Test Suites: 1 failed, 1 passed, 2 total\nTests:       3 passed, 3 total', null],
    [' Test Files  1 passed (1)\n      Tests  3 passed (3)\n     Errors  1 error', null],
    [' Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 3 passed (4)', '1 failed, 3 passed'],
    ['Tests  2 passed (2)\nTests  3 passed (3)', null],
    ['…Tests  12 passed (12)', null],
    [`${CUT_OUTPUT_NOTE}Tests  12 passed (12)`, null],
    ['All good', null]
  ])('takes the result of tests from the output only when it is certain', (output, result) => {
    expect(stepOf(call({ target: 'npm test', output })).result).toBe(result)
  })

  it.each([
    ['spaces after Tests', `Tests${' '.repeat(90_000)}`],
    ['counts without a time', `= ${'passed '.repeat(12_000)}`]
  ])('reads a very long line of %s without a stall', (_, output) => {
    const start = performance.now()
    expect(stepOf(call({ target: 'npm test', output })).result).toBeNull()
    expect(performance.now() - start).toBeLessThan(500)
  })

  it('takes no result from the end of an output that came in parts', () => {
    const summary = '\nTests  12 passed (12)'
    const result = (length: number) =>
      stepOf(call({ target: 'npm test', output: summary.padStart(length, 'x') })).result
    expect([result(MAX_TOOL_TEXT - 1), result(MAX_TOOL_TEXT)]).toEqual(['12 passed', null])
  })

  it.each([
    ['Found 4 files\na.ts', '4 files'],
    ['No matches found', 'no matches'],
    ['a.ts:1:date', null]
  ])('counts what a search found only when the output says so', (output, result) => {
    expect(stepOf(call({ name: 'Grep', target: 'date', output })).result).toBe(result)
  })
})

describe('the changed lines of a diff', () => {
  it.each([
    ['@@ -1,3 +1,4 @@\n a\n-b\n+c\n+d\n e', { added: 2, removed: 1 }],
    // The change itself has lines that look like the header of a file.
    ['--- a.md\n+++ a.md\n@@ -1,2 +1,2 @@\n--- old\n+++ new\n same', { added: 1, removed: 1 }],
    ['--- a.ts\n+one\n+two', { added: 2, removed: 0 }],
    ['--- a.ts\n@@ -1 +1 @@\n-a\n+b\n--- b.ts\n@@ -1 +1,2 @@\n a\n+b', { added: 2, removed: 1 }],
    // Codex deletes two files with comments that look like the header of a file.
    [
      '--- a.sql\n@@ -1,3 +0,0 @@\n--- one\n-x\n--- two\n--- b.sql\n@@ -1,1 +0,0 @@\n--- only',
      { added: 0, removed: 4 }
    ],
    ['@@ -1 +1 @@\n-a\n+b…', null],
    [`${CUT_DIFF_NOTE}@@ -1 +1 @@\n-a\n+b`, null],
    [null, null]
  ])('are counted without the headers', (diff, lines) => {
    expect(diffLines(diff)).toEqual(lines)
  })
})
