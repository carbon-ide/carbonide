import { describe, expect, it } from 'vitest'
import {
  listPrograms,
  parsePiped,
  parsePrograms,
  programsBelow,
  programsLeft,
  runningPrograms,
  type Program
} from './terminal-programs'
import { findShell, shellEnvironment } from './terminal-shell'

const program = (pid: number, parent: number, name: string, fields: Partial<Program> = {}): Program => ({
  pid,
  parent,
  name,
  started: String(pid),
  tty: 'ttys001',
  foreground: 10,
  ...fields
})

const names = (all: Program[]): string[] => runningPrograms(all, 10, ['zsh'])

describe('runningPrograms', () => {
  it('has the program with the keyboard first, and nothing for a shell that waits', () => {
    expect(names([program(1, 0, 'init', { tty: null }), program(10, 1, '-zsh')])).toEqual([])
    const shell = program(10, 1, '-zsh', { foreground: 12 })
    expect(names([shell, program(11, 10, 'node'), program(12, 10, 'vim')])).toEqual(['vim', 'node'])
  })

  it('leaves out the helpers of the prompt, but not a shell inside the shell', () => {
    const helpers = [program(11, 10, 'gitstatusd-linux'), program(12, 11, 'git'), program(13, 10, 'zsh', { piped: true })]
    expect(names([program(10, 1, 'zsh'), ...helpers])).toEqual([])
    expect(names([program(10, 1, 'zsh', { foreground: 13 }), ...helpers])).toEqual(['zsh'])
  })

  it('has a shell that works in the background, but not a copy of the shell in a terminal of its own', () => {
    const shell = program(10, 1, 'zsh')
    expect(names([shell, program(11, 10, 'zsh')])).toEqual(['zsh'])
    expect(names([shell, program(11, 10, 'zsh', { tty: 'ttys009' })])).toEqual([])
  })

  it('has a program that took the place of the shell', () => {
    expect(names([program(10, 1, 'vim')])).toEqual(['vim'])
  })

  it('has a program whose parent is gone, and none of another terminal', () => {
    const others = [program(20, 1, 'node'), program(21, 20, 'esbuild', { tty: null }), program(30, 1, 'top', { tty: 'ttys002' })]
    const all = [program(10, 1, 'zsh'), ...others]
    expect(programsBelow(all, 10).map(({ pid }) => pid)).toEqual([20, 21])
  })

  it('follows what an ended shell left, and never a later program with the same number', () => {
    const known = [program(11, 10, 'node')]
    const child = program(12, 11, 'esbuild', { tty: null })
    const numbers = (all: Program[], justEnded = false): number[] =>
      programsLeft(all, 10, known, justEnded).map(({ pid }) => pid)
    expect(numbers([program(11, 1, 'node', { tty: null }), child])).toEqual([11, 12])
    expect(numbers([program(11, 1, 'node', { started: 'later' }), child])).toEqual([])
    // Only the session still says where a program belongs that was never listed before.
    const unseen = program(13, 1, 'sleep', { tty: null, session: 10 })
    expect(numbers([unseen], true)).toEqual([13])
    expect(numbers([unseen])).toEqual([])
    expect(numbers([program(11, 1, 'node', { session: 10 }), unseen])).toEqual([11, 13])
  })

  it('lets no control characters of a name through', () => {
    const [name] = names([program(10, 1, 'zsh'), program(11, 10, `a\x1b]0;b\n\u202e${'c'.repeat(100)}`)])
    expect(name).toBe(`a]0;b${'c'.repeat(35)}`)
  })
})

describe('the list of processes', () => {
  it('reads the output of ps on macOS', () => {
    const output = [
      '    1     0     0 Ss   ??       Mon Dec 21 08:00:00 2026     /sbin/launchd',
      '  500     1   512 Ss   ttys003  Mon Dec 21 09:00:00 2026     -zsh',
      '  512   500   512 S+   ttys003  Mon Dec 21 09:01:00 2026     /Applications/My App/node',
      '  513   500   512 Z+   ttys003  Mon Dec 21 09:01:00 2026     (gone)'
    ].join('\n')
    expect(parsePrograms(output)).toEqual([
      expect.objectContaining({ pid: 1, tty: null, name: 'launchd' }),
      expect.objectContaining({ pid: 500, tty: 'ttys003', foreground: 512, name: '-zsh' }),
      expect.objectContaining({ pid: 512, parent: 500, name: 'node', started: 'Mon Dec 21 09:01:00 2026' })
    ])
  })

  it('reads from lsof on macOS which programs write into a pipe', () => {
    const output = ['p512', 'f1', 'tCHR', 'p513', 'f1', 'tPIPE', 'p514', 'f1', 'tFIFO', ''].join('\n')
    expect([...parsePiped(output)]).toEqual([513, 514])
  })

  it('has this process on this system', async () => {
    expect(await listPrograms()).toContainEqual(expect.objectContaining({ pid: process.pid, parent: process.ppid }))
  })
})

describe('findShell', () => {
  const has =
    (...files: string[]) =>
    (file: string): boolean =>
      files.includes(file)

  it('takes the shell of the person, and never another one in its place', () => {
    const isProgram = has('/bin/bash', '/usr/bin/fish')
    const env = { SHELL: '/usr/bin/fish' }
    expect(findShell({ env, platform: 'linux', isProgram })).toMatchObject({ shell: { file: '/usr/bin/fish', args: [] } })
    expect(findShell({ env, platform: 'darwin', isProgram })).toMatchObject({ shell: { args: ['-l'] } })
    expect(findShell({ env: {}, platform: 'linux', isProgram, accountShell: () => '/bin/gone' })).toEqual({
      error: 'Your shell /bin/gone was not found, or it cannot be started.'
    })
    // A relative path could name a file of the project.
    expect(findShell({ env: { SHELL: 'fish' }, platform: 'linux', isProgram: () => true })).toHaveProperty('error')
    expect(findShell({ env: {}, platform: 'linux', isProgram, accountShell: () => null })).toMatchObject({
      shell: { file: '/bin/bash' }
    })
  })

  it('prefers the newest PowerShell on Windows', () => {
    const env = { Path: '.;C:\\Tools;C:\\Program Files\\PowerShell\\7', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' }
    const newest = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    const old = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    const search = (...files: string[]) => findShell({ env, platform: 'win32', isProgram: has(...files) })
    expect(search(newest, old, env.ComSpec)).toMatchObject({ shell: { file: newest } })
    expect(search(old, env.ComSpec)).toMatchObject({ shell: { file: old } })
    expect(search(env.ComSpec)).toMatchObject({ shell: { file: env.ComSpec, names: ['cmd.exe'] } })
    expect(search()).toHaveProperty('error')
  })
})

describe('shellEnvironment', () => {
  it('keeps what belongs to the person, and nothing that Carbonide holds for itself or its agents', () => {
    const own = { PATH: '/bin', HOME: '/home/ada', NPM_TOKEN: 'mine', EDITOR: 'vim' }
    const held = {
      ANTHROPIC_API_KEY: 'a',
      ANTHROPIC_AUTH_TOKEN: 'b',
      CLAUDE_CODE_OAUTH_TOKEN: 'c',
      CODEX_API_KEY: 'd',
      OPENAI_API_KEY: 'e',
      cursor_api_key: 'f',
      TITLES_API_KEY: 'g',
      CARBONIDE_HOST_TAG: 'h',
      CARBONIDE_DEV_LAUNCH_TOKEN: 'i',
      ELECTRON_RUN_AS_NODE: '1',
      npm_lifecycle_event: 'dev',
      TMUX: 'outer'
    }
    expect(shellEnvironment({ ...own, ...held, EMPTY: undefined }, 'TITLES_API_KEY', 'linux')).toEqual({
      ...own,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'Carbonide'
    })
  })

  it('gives programs on macOS a language', () => {
    expect(shellEnvironment({}, '', 'darwin').LANG).toBe('en_US.UTF-8')
    expect(shellEnvironment({ LANG: 'de_DE.UTF-8' }, '', 'darwin').LANG).toBe('de_DE.UTF-8')
  })
})
