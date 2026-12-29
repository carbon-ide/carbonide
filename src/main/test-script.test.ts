import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NO_TEST_SCRIPT } from '../shared/tests'
import { readTestScript, reportArguments, runnerOf, testCommand } from './test-script'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'carbonide-script-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const write = (content: unknown): void =>
  writeFileSync(join(root, 'package.json'), typeof content === 'string' ? content : JSON.stringify(content))

describe('the test script of a project', () => {
  it('says in one line why there is none', () => {
    expect(readTestScript(root)).toEqual({ error: 'This project has no package.json.' })
    for (const content of [{}, null, { scripts: null }, { scripts: { build: 'x' } }, { scripts: { test: ' ' } }, { scripts: { test: 7 } }]) {
      write(content)
      expect(readTestScript(root)).toEqual({ error: NO_TEST_SCRIPT })
    }
    write('{ "scripts": ')
    expect(readTestScript(root)).toEqual({ error: 'The package.json of this project is not valid JSON.' })
  })

  it('runs with the package manager of the project', () => {
    write({ scripts: { test: 'vitest run' } })
    expect(readTestScript(root)).toEqual({ script: 'vitest run', manager: 'npm' })
    writeFileSync(join(root, 'pnpm-lock.yaml'), '')
    expect(readTestScript(root)).toMatchObject({ manager: 'pnpm' })
    write({ scripts: { test: 'vitest run' }, packageManager: 'yarn@4.1.0' })
    expect(readTestScript(root)).toMatchObject({ manager: 'yarn' })
  })
})

describe('the runner of a script', () => {
  it.each([
    ['vitest', 'vitest'],
    ['vitest run --coverage', 'vitest'],
    ['tsc --noEmit && vitest run', 'vitest'],
    ['npx vitest run', 'vitest'],
    ['pnpm exec vitest run src', 'vitest'],
    ['TZ=UTC jest', 'jest'],
    ['cross-env NODE_ENV=test jest --ci', 'jest'],
    ['dotenv -e .env.test -- jest', 'jest'],
    ['node --experimental-vm-modules node_modules/jest/bin/jest.js', 'jest'],
    ['jest -t "a && b"', 'jest']
  ])('finds it in %s', (script, runner) => {
    expect(runnerOf(script)).toBe(runner)
  })

  // The arguments for the results would go to another program, or replace what the script asks for.
  it.each([
    'node --test',
    'echo vitest',
    'vitest run && eslint .',
    'vitest run; echo done',
    'vitest run &',
    'jest | tee log',
    'jest > log.txt',
    '(cd web && vitest run)',
    'npm run test:unit',
    "start-server-and-test dev 3000 'vitest run'",
    'jest --json',
    'vitest run --outputFile=results.xml',
    'jest -- src',
    'vitest run "',
    'eslint-plugin-jest',
    ''
  ])('leaves %s as it is', (script) => {
    expect(runnerOf(script)).toBeNull()
  })
})

describe('the command', () => {
  it('passes the arguments on to the script', () => {
    const vitest = reportArguments('vitest', '/tmp/r/results.json')
    expect(testCommand('npm', vitest, false)).toBe(
      'npm run test -- --reporter=default --reporter=json --outputFile.json=/tmp/r/results.json'
    )
    expect(testCommand('pnpm', reportArguments('jest', '/tmp/r/results.json'), false)).toBe(
      'pnpm run test --json --testLocationInResults --outputFile=/tmp/r/results.json'
    )
    expect(testCommand('npm', [], false)).toBe('npm run test')
  })

  it('quotes a path with spaces and quotes', () => {
    expect(testCommand('yarn', ["--outputFile=/tmp/Ada's files/r"], false)).toBe(
      "yarn run test '--outputFile=/tmp/Ada'\\''s files/r'"
    )
    expect(testCommand('yarn', ['--outputFile=C:\\My files\\r'], true)).toBe('yarn run test "--outputFile=C:\\My files\\r"')
  })
})
