import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readContainedFile } from '../host/contained-file'
import { NO_TEST_SCRIPT, type TestRunner } from '../shared/tests'

const MAX_PACKAGE_BYTES = 5 * 1024 * 1024

export type TestScript = { script: string; manager: PackageManager }
type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'

const LOCK_FILES: Array<[string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun']
]

/** Reads the `test` script of the project, or says in one line why there is none to run. */
export function readTestScript(root: string): TestScript | { error: string } {
  const read = readContainedFile(root, join(root, 'package.json'), { maxBytes: MAX_PACKAGE_BYTES })
  if (read.status !== 'ok') {
    return { error: read.status === 'missing' ? 'This project has no package.json.' : 'The package.json of this project cannot be read.' }
  }
  let content: { scripts?: { test?: unknown } | null; packageManager?: unknown } | null
  try {
    content = JSON.parse(read.text.replace(/^\uFEFF/, ''))
  } catch {
    return { error: 'The package.json of this project is not valid JSON.' }
  }
  const script = content?.scripts?.test
  if (typeof script !== 'string' || script.trim() === '') {
    return { error: NO_TEST_SCRIPT }
  }
  const named = /^(npm|pnpm|yarn|bun)@/.exec(String(content?.packageManager ?? ''))?.[1] as PackageManager | undefined
  const manager = named ?? LOCK_FILES.find(([file]) => existsSync(join(root, file)))?.[1] ?? 'npm'
  return { script, manager }
}

/** Splits a command into its words. Null when it has something that only a shell can work out. */
function wordsOf(script: string): string[] | null {
  const words: string[] = []
  let word: string | null = null
  let quote: string | null = null
  for (let at = 0; at < script.length; at += 1) {
    const letter = script[at]!
    if (quote !== null) {
      if (letter === quote) {
        quote = null
      } else {
        word += letter
      }
    } else if (letter === '"' || letter === "'") {
      quote = letter
      word ??= ''
    } else if (/\s/.test(letter)) {
      if (word !== null) {
        words.push(word)
        word = null
      }
      if (letter === '\n') {
        words.push(';')
      }
    } else if (/[&|;]/.test(letter)) {
      if (word !== null) {
        words.push(word)
        word = null
      }
      words.push(';')
    } else if (/[()`#<>]/.test(letter)) {
      return null
    } else {
      word = (word ?? '') + letter
    }
  }
  if (quote !== null) {
    return null
  }
  return word === null ? words : [...words, word]
}

/** What can stand in front of a runner and passes on all arguments after it. */
const WRAPPER = /^(?:\w+=.*|cross-env|cross-env-shell|npx|pnpm|yarn|bun|bunx|exec|env|dotenv|\.env[\w.]*|node|--|-{1,2}[\w-]+(?:=.*)?)$/
const RUNNER = /(?:^|[\\/])(vitest|jest)(?:\.[cm]?js|\.cmd)?$/
/** The script already writes its results somewhere, or gives everything after this to the tests. */
const OWN_RESULTS = /^(?:--|--json|--outputFile(?:[.=].*)?)$/

/**
 * The runner that gets the arguments after the script. Null when another program would get them, as in
 * `vitest run && eslint .`, because that could fail with them.
 */
export function runnerOf(script: string): TestRunner | null {
  const words = wordsOf(script)
  if (!words) {
    return null
  }
  const last = words.slice(words.lastIndexOf(';') + 1)
  const at = last.findIndex((word) => RUNNER.test(word))
  const isOurs = at >= 0 && last.slice(0, at).every((word) => WRAPPER.test(word)) && !last.slice(at + 1).some((word) => OWN_RESULTS.test(word))
  return isOurs ? (RUNNER.exec(last[at]!)![1] as TestRunner) : null
}

/** The arguments that make the runner also write its results to `file`. */
export function reportArguments(runner: TestRunner, file: string): string[] {
  return runner === 'vitest'
    ? ['--reporter=default', '--reporter=json', `--outputFile.json=${file}`]
    : ['--json', '--testLocationInResults', `--outputFile=${file}`]
}

function quoted(word: string, windows: boolean): string {
  if (/^[\w./:=@\\-]+$/.test(word) && (windows || !word.includes('\\'))) {
    return word
  }
  return windows ? `"${word}"` : `'${word.replaceAll("'", "'\\''")}'`
}

/** The command for the shell. The package manager runs the script, so the programs of the project are found. */
export function testCommand(manager: PackageManager, args: string[], windows = process.platform === 'win32'): string {
  // Only npm keeps arguments for itself without the dashes. The others would pass the dashes on.
  const rest = args.length > 0 && manager === 'npm' ? ['--', ...args] : args
  return [manager, 'run', 'test', ...rest].map((word) => quoted(word, windows)).join(' ')
}
