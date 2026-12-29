import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isTestRunning, MAX_TEST_OUTPUT, NO_TEST_SCRIPT, type TestRun } from '../shared/tests'
import { createTests, type Tests } from './tests'

const WAIT = { timeout: 60_000, interval: 50 }
const LONG = 90_000

let root: string
let runs: TestRun[]
let tests: Tests
/** More variables for the environment of the tests. */
let variables: Record<string, string>
const allowed = async (): Promise<null> => null

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-tests-project-')))
  runs = []
  variables = {}
  // The tests of Carbonide run in Vitest too, and its variables would change the inner run.
  const outer = Object.entries(process.env).filter(([name]) => !/^(?:VITEST|VITE_|TEST$|NODE_ENV$|NODE_OPTIONS$|CI$)/.test(name))
  tests = createTests({
    onUpdate: (_root, run) => runs.push(run),
    titleKey: () => 'MY_TITLE_KEY',
    env: () => ({ ...Object.fromEntries(outer), CURSOR_API_KEY: 'secret-agent', MY_TITLE_KEY: 'secret-title', ...variables })
  })
})

afterEach(async () => {
  await tests.closeAll()
  rmSync(root, { recursive: true, force: true })
})

function project(script: string | undefined, files: Record<string, string> = {}): void {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'shop', type: 'module', scripts: { test: script } }))
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(root, name), text)
  }
}

/** Puts a program where the package manager looks for the programs of a project. */
function program(name: string, code: string): void {
  mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
  writeFileSync(join(root, 'node_modules/.bin', name), `#!/usr/bin/env node\n${code}`, { mode: 0o755 })
  writeFileSync(join(root, 'node_modules/.bin/package.json'), '{"type":"commonjs"}')
}

async function finished(): Promise<TestRun> {
  expect(await tests.run(root, allowed)).toEqual({ ok: true })
  return vi.waitFor(() => {
    const run = runs.at(-1)
    if (!run || isTestRunning(run)) {
      throw new Error(`Still running: ${run?.output}`)
    }
    return run
  }, WAIT)
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A stand-in for Jest, which is not a package of Carbonide. It writes the results that Jest writes. */
const FAKE_JEST = `
const fs = require('node:fs')
const file = process.argv.find((word) => word.startsWith('--outputFile=')).slice(13)
if (!process.argv.includes('--json')) process.exit(9)
console.error('Tests: 1 failed, 1 passed')
`

describe.skipIf(process.platform === 'win32')('a run of the tests', () => {
  it(
    'lists the results of the real Vitest by file',
    async () => {
      project('vitest run', {
        'sum.test.js': [
          "import { describe, expect, it } from 'vitest'",
          "describe('sum', () => {",
          "  it('adds', () => expect(1 + 1).toBe(2))",
          "  it('fails', () => {",
          '    expect(1 + 1).toBe(3)',
          '  })',
          "  it.skip('waits', () => undefined)",
          '})'
        ].join('\n'),
        'broken.test.js': "import './missing.js'\n"
      })
      mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
      symlinkSync(resolve('node_modules/vitest'), join(root, 'node_modules/vitest'))
      symlinkSync(resolve('node_modules/vitest/vitest.mjs'), join(root, 'node_modules/.bin/vitest'))

      const run = await finished()
      expect(run).toMatchObject({ status: 'failed', runner: 'vitest', note: null })
      expect(run.report).toMatchObject({ passed: 1, failed: 1, skipped: 1, brokenFiles: 1 })
      const sum = run.report?.files.find(({ path }) => path === 'sum.test.js')
      expect(sum?.tests[0]).toMatchObject({ name: 'sum › fails', status: 'failed', line: 5 })
      expect(sum?.tests[0]?.message).toContain('expected 2 to be 3')
      expect(run.report?.files.find(({ path }) => path === 'broken.test.js')?.problem?.message).toContain('missing.js')
      expect(run.output).toContain('sum.test.js')
    },
    LONG
  )

  it(
    'lists the results of Jest by file',
    async () => {
      project('jest')
      program(
        'jest',
        `${FAKE_JEST}
const name = process.cwd() + '/a.test.js'
fs.writeFileSync(file, JSON.stringify({ testResults: [{ name, status: 'failed', message: '', assertionResults: [
  { ancestorTitles: ['cart'], title: 'adds', status: 'passed', failureMessages: [], location: { line: 2, column: 1 } },
  { ancestorTitles: ['cart'], title: 'pays', status: 'failed', failureMessages: ['Error: no money\\n    at Object.<anonymous> (' + name + ':8:3)'], location: { line: 6, column: 1 } }
] }] }))
process.exitCode = 1`
      )
      const run = await finished()
      expect(run).toMatchObject({ status: 'failed', runner: 'jest', note: null, report: { passed: 1, failed: 1 } })
      expect(run.report?.files[0]?.tests[0]).toMatchObject({ name: 'cart › pays', line: 8 })
      expect(run.output).toContain('Tests: 1 failed, 1 passed')
    },
    LONG
  )

  it(
    'shows the output when the results are broken or missing',
    async () => {
      project('jest')
      program('jest', `${FAKE_JEST}\nfs.writeFileSync(file, '{"testResults": [{')`)
      expect(await finished()).toMatchObject({
        status: 'passed',
        report: null,
        note: 'The results of Jest could not be read.',
        output: expect.stringContaining('Tests: 1 failed')
      })
      program('jest', `${FAKE_JEST}\nprocess.exitCode = 2`)
      expect(await finished()).toMatchObject({
        status: 'failed',
        report: null,
        note: 'The results of Jest could not be read. The script ended with code 2.'
      })
    },
    LONG
  )

  it(
    'says so when no test failed but the script did',
    async () => {
      project('jest')
      const results = (tests: string): string =>
        `${FAKE_JEST}\nfs.writeFileSync(file, JSON.stringify({ testResults: [{ name: process.cwd() + '/a.js', status: 'passed', assertionResults: [${tests}] }] }))\nprocess.exitCode = 1`
      program('jest', results("{ title: 'a', status: 'passed' }"))
      expect(await finished()).toMatchObject({
        status: 'failed',
        note: 'No test failed, but the script ended with code 1. The output says why.'
      })
      program('jest', results(''))
      expect((await finished()).note).toMatch(/^No test ran/)
    },
    LONG
  )

  it(
    'shows the output of another runner and whether it passed, without the secrets of Carbonide',
    async () => {
      project('node check.js', {
        'check.js': "console.log('\\u001b[32mall fine\\u001b[0m', process.argv.length, JSON.stringify(process.env))"
      })
      const run = await finished()
      expect(run).toMatchObject({ status: 'passed', runner: null, report: null, note: null, outputCut: false })
      expect(run.output).toContain('all fine 2 ')
      expect(run.output).not.toContain('secret-agent')
      expect(run.output).not.toContain('secret-title')

      project('node -e "process.exit(3)"')
      expect(await finished()).toMatchObject({ status: 'failed', note: 'The script ended with code 3.' })
    },
    LONG
  )

  it.skipIf(!existsSync('/bin/bash'))(
    'finds a package manager that only .bashrc sets up',
    async () => {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ packageManager: 'yarn@1.22.22', scripts: { test: 'node check.js' } }))
      mkdirSync(join(root, 'tools'))
      writeFileSync(join(root, 'tools/yarn'), '#!/bin/sh\necho "my yarn $* in $(pwd)"\necho "an error" >&2\nexit 4\n', { mode: 0o755 })
      // As in the file of many systems, nothing below the first line is read by a shell that is not interactive.
      writeFileSync(join(root, '.bashrc'), `case $- in *i*) ;; *) return ;; esac\nexport PATH="${root}/tools:$PATH"\necho Welcome\ncd /\n`)
      // On macOS the shell is a login shell, which reads this file and not .bashrc.
      writeFileSync(join(root, '.bash_profile'), '. "$HOME/.bashrc"\n')
      variables = { SHELL: '/bin/bash', HOME: root }
      const run = await finished()
      expect(run).toMatchObject({ status: 'failed', note: 'The script ended with code 4.' })
      expect(run.output.trim().split('\n').sort()).toEqual(['an error', `my yarn run test in ${root}`])
    },
    LONG
  )

  it(
    'keeps only the end of a long output',
    async () => {
      project('node long.js', {
        'long.js': "for (let i = 0; i < 60000; i += 1) console.log('line ' + i)\nconsole.log('the end')"
      })
      const run = await finished()
      expect(run.outputCut).toBe(true)
      expect(run.output.length).toBeLessThanOrEqual(MAX_TEST_OUTPUT)
      expect(run.output).toContain('the end')
      expect(run.output).not.toContain('line 1\n')
    },
    LONG
  )

  it(
    'stops the script with everything it started',
    async () => {
      project('node parent.js', {
        // The second program leaves the group of the first one, and its parent ends.
        'parent.js': [
          "import { spawn } from 'node:child_process'",
          "const middle = 'const c = require(\"child_process\").spawn(process.execPath, [\"-e\", \"setInterval(() => {}, 1000)\"], { detached: true, stdio: \"ignore\" }); require(\"fs\").writeFileSync(\"pid\", String(c.pid)); c.unref()'",
          "spawn(process.execPath, ['-e', middle], { stdio: 'ignore' })",
          "console.log('started')",
          'setInterval(() => {}, 1000)'
        ].join('\n')
      })
      expect(await tests.run(root, allowed)).toEqual({ ok: true })
      expect(await tests.run(root, allowed)).toEqual({ ok: false, error: 'The tests are already running.' })
      const pid = await vi.waitFor(() => {
        const text = readFileSync(join(root, 'pid'), 'utf8')
        expect(text).not.toBe('')
        expect(runs.at(-1)?.output).toContain('started')
        return Number(text)
      }, WAIT)
      expect(alive(pid)).toBe(true)

      await tests.stop()
      expect(runs.some(({ status }) => status === 'stopping')).toBe(true)
      expect(runs.at(-1)).toMatchObject({ status: 'stopped', note: null })
      await vi.waitFor(() => expect(alive(pid)).toBe(false), WAIT)
    },
    LONG
  )

  it(
    'ends with its project, and says nothing more then',
    async () => {
      project('node wait.js', { 'wait.js': "console.log('pid ' + process.pid)\nsetInterval(() => {}, 1000)" })
      await tests.run(root, allowed)
      const pid = await vi.waitFor(() => {
        const found = /pid (\d+)/.exec(runs.at(-1)?.output ?? '')
        expect(found).not.toBeNull()
        return Number(found?.[1])
      }, WAIT)
      await tests.closeAll(root)
      expect(alive(pid)).toBe(true)
      const before = runs.length
      await tests.closeAll('/another')
      await vi.waitFor(() => expect(alive(pid)).toBe(false), WAIT)
      expect(runs).toHaveLength(before)
      expect(tests.state(root).run).toBeNull()
    },
    LONG
  )

  it(
    'names the files that changed since the run',
    async () => {
      project('node -e 0')
      await finished()
      tests.filesChanged('/another', ['/another/a.ts'])
      expect(tests.state(root).run?.changed).toEqual([])
      tests.filesChanged(root, [join(root, 'lib/a.ts')])
      tests.filesChanged(root, [join(root, 'lib/a.ts'), join(root, 'b.ts')])
      expect(runs.at(-1)?.changed).toEqual(['lib/a.ts', 'b.ts'])
      expect((await finished()).changed).toEqual([])
    },
    LONG
  )
})

describe('the tests of a project', () => {
  it('never start by looking at them, and need a script', async () => {
    project('node -e "require(\'fs\').writeFileSync(\'ran\', \'\')"')
    expect(tests.state(root)).toEqual({ root, unavailable: null, run: null })
    project(undefined)
    expect(tests.state(root)).toEqual({ root, unavailable: NO_TEST_SCRIPT, run: null })
    expect(await tests.run(root, allowed)).toEqual({ ok: false, error: NO_TEST_SCRIPT })
    expect(runs).toEqual([])
    expect(existsSync(join(root, 'ran'))).toBe(false)
  })

  it('do not start in a project that is not open, or that closes meanwhile', async () => {
    project('node -e 0')
    expect(await tests.run(root, async () => 'That project is not open.')).toEqual({
      ok: false,
      error: 'That project is not open.'
    })
    const closes = async (): Promise<null> => {
      await tests.closeAll()
      return null
    }
    expect(await tests.run(root, closes)).toMatchObject({ ok: false })
    expect(runs).toEqual([])
  })
})
