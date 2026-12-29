import { spawn as spawnProcess } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_TERMINALS, type TerminalEvent } from '../shared/terminal'
import { listPrograms } from './terminal-programs'
import { createTerminals, type Spawn, type Terminals } from './terminals'

/**
 * With `on`, no program can be ended, as with one of another user. With `unlisted`, none can be listed either. With
 * `noStart`, the start of a shell cannot be read.
 */
const stuck = vi.hoisted(() => ({ on: false, unlisted: false, noStart: false }))

vi.mock('../host/process-tree', async (original) => {
  const actual = await original<typeof import('../host/process-tree')>()
  const processTree: typeof actual.processTree = (target) => {
    const tree = actual.processTree(target)
    return {
      ...tree,
      remember: async () => (stuck.unlisted ? undefined : tree.remember()),
      end: async (...args) => {
        if (stuck.unlisted) {
          return 'unknown'
        }
        if (stuck.on) {
          await tree.remember()
          return 'running'
        }
        return tree.end(...args)
      }
    }
  }
  const startOf: typeof actual.startOf = async (pid) => (stuck.noStart ? undefined : actual.startOf(pid))
  return { ...actual, processTree, startOf }
})

const SIZE = { cols: 80, rows: 24 }
const WAIT = { timeout: 15_000, interval: 50 }

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

let folder: string
let events: TerminalEvent[]
let terminals: Terminals

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-terminal-')))
  events = []
})

afterEach(async () => {
  stuck.on = false
  stuck.unlisted = false
  stuck.noStart = false
  await terminals.closeAll()
  rmSync(folder, { recursive: true, force: true })
})

function create(options: Partial<Parameters<typeof createTerminals>[0]> = {}): void {
  terminals = createTerminals({
    onEvent: (event) => {
      events.push(event)
      if (event.type === 'output') {
        terminals.shown(event.id, event.text.length)
      }
    },
    titleKey: () => '',
    // A shell without the files of the person, so that the prompt is the same everywhere.
    env: () => ({ PATH: process.env.PATH, HOME: folder, SHELL: '/bin/sh', PS1: '$ ', CURSOR_API_KEY: 'secret-key' }),
    ...options
  })
}

function outputOf(id: string): string {
  return events.flatMap((event) => (event.type === 'output' && event.id === id ? [event.text] : [])).join('')
}

async function open(): Promise<string> {
  const started = await terminals.open(folder, SIZE)
  if (!started.ok) {
    throw new Error(started.error)
  }
  return started.id
}

/** Types a command and gives the first match of its output. The match must not fit the typed command itself. */
async function run(id: string, command: string, expected: RegExp): Promise<string> {
  terminals.write(id, `${command}\r`)
  return vi.waitFor(() => {
    const match = expected.exec(outputOf(id))
    if (!match) {
      throw new Error(`Not in the output: ${outputOf(id)}`)
    }
    return match[1] ?? match[0]
  }, WAIT)
}

describe.skipIf(process.platform === 'win32')('terminals with a real shell', () => {
  it('starts the shell in the project folder, in a real terminal and without the keys of the agents', async () => {
    create()
    const id = await open()
    expect(await run(id, 'echo "at:$(pwd)"', /at:(\/\S+)/)).toBe(folder)
    expect(await run(id, 'test -t 0 && test -t 1 && echo "is a $((1 + 1)) way tty"', /is a 2 way tty/)).toBeTruthy()
    expect(await run(id, 'echo "[$TERM|$CURSOR_API_KEY]"', /\[(xterm[^\]$]*)\]/)).toBe('xterm-256color|')
  })

  it('tells the program about a new size', async () => {
    create()
    const id = await open()
    expect(await run(id, 'echo "size:$(stty size)"', /size:(\d+ \d+)/)).toBe('24 80')
    expect(terminals.resize(id, { cols: 101, rows: 33 })).toBe(true)
    expect(await run(id, 'echo "then:$(stty size)"', /then:(\d+ \d+)/)).toBe('33 101')
  })

  it('stops the program in front with Ctrl C, and keeps the shell', async () => {
    create()
    const id = await open()
    terminals.write(id, 'sleep 300\r')
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'program', id, program: 'sleep' }), WAIT)
    terminals.write(id, '\x03')
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: 'program', id, program: null }), WAIT)
    expect(await run(id, 'echo "still $((40 + 2))"', /still 42/)).toBeTruthy()
  })

  it('keeps several terminals apart', async () => {
    create()
    const [one, two] = [await open(), await open()]
    await run(one, 'echo "one $((1 + 10))"', /one 11/)
    await run(two, 'echo "two $((2 + 20))"', /two 22/)
    expect(outputOf(one)).not.toContain('two')
    expect(outputOf(two)).not.toContain('one')
    await terminals.close(one, true)
    expect(terminals.count()).toBe(1)
    expect(terminals.write(one, 'x')).toBe(false)
    expect(await run(two, 'echo "two $((3 + 30))"', /two 33/)).toBeTruthy()
  })

  it('asks before it closes a terminal with a running program, and then ends everything that was started', async () => {
    create()
    const id = await open()
    const background = Number(await run(id, 'sleep 301 & echo "bg:$!:"', /bg:(\d+):/))
    // It ignores the hangup and its parent is gone, so only the terminal still says where it belongs.
    const orphan = Number(await run(id, "sh -c \"trap '' HUP; sleep 302 & echo orphan:\\$!:\"", /orphan:(\d+):/))
    const nested = Number(await run(id, "sh -c 'sleep 303 & echo nested:$!:; wait'", /nested:(\d+):/))
    expect([background, orphan, nested].every(alive)).toBe(true)

    const refused = await terminals.close(id, false)
    expect(refused).toMatchObject({ closed: false, programs: expect.arrayContaining(['sleep']) })
    expect(await terminals.running()).toContain('sleep')
    expect(alive(nested)).toBe(true)

    expect(await terminals.close(id, true)).toEqual({ closed: true, left: [] })
    await vi.waitFor(() => expect([background, orphan, nested].filter(alive)).toEqual([]), WAIT)
    expect(terminals.count()).toBe(0)
    expect(await terminals.running()).toEqual([])
  })

  it('asks before it closes a terminal with a shell that works in the background', async () => {
    create()
    const id = await open()
    const job = Number(await run(id, 'mkfifo wait; (read line < wait) & echo "job:$!:"', /job:(\d+):/))
    expect(await terminals.close(id, false)).toEqual({ closed: false, programs: ['sh'] })
    expect(await terminals.close(id, true)).toEqual({ closed: true, left: [] })
    expect(alive(job)).toBe(false)
  })

  it('does not count a copy of the shell that writes into a pipe, as the prompt keeps one', async () => {
    create()
    const id = await open()
    await run(id, 'mkfifo wait out; (read line < wait) > out & exec 3< out; echo "ready $((1 + 1))"', /ready 2/)
    expect(await terminals.close(id, false)).toEqual({ closed: true, left: [] })
  })

  it('knows what a shell left in the background until that ends', async () => {
    create()
    const id = await open()
    const jobs = await run(id, 'sleep 304 & a=$!; sleep 305 & echo "jobs:$a $!:"', /jobs:(\d+ \d+):/)
    const [one = 0, two = 0] = jobs.split(' ').map(Number)
    terminals.write(id, 'exit\r')
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'exit', id, code: 0 }), WAIT)
    expect([one, two].every(alive)).toBe(true)
    expect(terminals.count()).toBe(1)
    expect(terminals.root()).toBe(folder)
    expect(await terminals.running()).toEqual(['sleep'])

    process.kill(one)
    await vi.waitFor(() => expect(alive(one)).toBe(false), WAIT)
    await terminals.closeAll(folder)
    expect(alive(two)).toBe(true)
    await terminals.closeAll()
    expect(alive(two)).toBe(false)
    expect(terminals.count()).toBe(0)
    expect(terminals.root()).toBeNull()
  })

  it('forgets what a shell left once it has ended by itself', async () => {
    create()
    const id = await open()
    const left = Number(await run(id, 'sleep 306 & echo "left:$!:"', /left:(\d+):/))
    terminals.write(id, 'exit\r')
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'exit', id, code: 0 }), WAIT)
    process.kill(left)
    await vi.waitFor(() => expect(alive(left)).toBe(false), WAIT)
    expect(await terminals.running()).toEqual([])
    expect(terminals.count()).toBe(0)
  })

  it('keeps a program that did not end with its terminal, and tries again with the next close', async () => {
    const onNotice = vi.fn()
    create({ onNotice })
    const id = await open()
    const job = Number(await run(id, "(trap '' HUP; exec sleep 307) & echo \"job:$!:\"", /job:(\d+):/))
    stuck.on = true
    expect(await terminals.close(id, true)).toEqual({
      closed: true,
      left: expect.arrayContaining([`sleep (${job})`])
    })
    expect(onNotice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`sleep (${job})`))
    expect(terminals.count()).toBe(1)
    expect(terminals.root()).toBe(folder)
    await vi.waitFor(async () => expect(await terminals.running()).toEqual(['sleep']), WAIT)
    await terminals.closeAll()
    expect(terminals.count()).toBe(1)

    stuck.on = false
    await terminals.closeAll()
    expect(alive(job)).toBe(false)
    expect(terminals.count()).toBe(0)
  })

  it('does not forget a terminal that closed while no list could be made', async () => {
    const unseen = 'A program that Carbonide cannot see'
    create({ list: async () => (stuck.unlisted ? null : listPrograms()) })
    // This shell ignores the hangup, so it goes on.
    const stubborn = await open()
    const loop = `trap '' HUP; exec sh -c 'echo "shell:$$:"; while :; do sleep 1; done'`
    const shell = Number(await run(stubborn, loop, /shell:(\d+):/))
    // This one ends, and nothing tells whether it left a program.
    const other = await open()
    await run(other, 'echo "ready $((1 + 1))"', /ready 2/)

    stuck.unlisted = true
    expect(await terminals.close(stubborn, true)).toMatchObject({ closed: true, left: [expect.any(String)] })
    expect(await terminals.close(other, true)).toEqual({ closed: true, left: [unseen] })
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'exit', id: other, code: 0 }), WAIT)
    expect(terminals.hasOpen()).toBe(false)

    stuck.unlisted = false
    expect(await terminals.running()).toEqual(expect.arrayContaining(['sh', unseen]))
    expect(terminals.count()).toBe(2)
    expect(alive(shell)).toBe(true)
    await terminals.closeAll()
    expect(alive(shell)).toBe(false)
    expect(terminals.count()).toBe(0)
  })

  it('never ends what belongs to a later process with the number of the shell', async () => {
    const other = spawnProcess('sleep', ['308'], { stdio: 'ignore' })
    try {
      let shell = 0
      create({
        list: async () =>
          (await listPrograms())?.map((program) =>
            program.pid === shell
              ? { ...program, started: 'later' }
              : program.pid === other.pid && shell > 0
                ? { ...program, parent: shell }
                : program
          ) ?? null
      })
      const id = await open()
      shell = Number(await run(id, 'echo "shell:$$:"', /shell:(\d+):/))
      expect(await terminals.close(id, false)).toMatchObject({ closed: false })
      expect(await terminals.close(id, true)).toEqual({ closed: true, left: [] })
      expect(other.exitCode ?? other.signalCode).toBeNull()
      expect(alive(other.pid ?? 0)).toBe(true)
    } finally {
      other.kill()
    }
  })

  it('keeps what is typed in a held terminal until it is let go', async () => {
    create()
    const id = await open()
    await run(id, 'echo "ready $((1 + 1))"', /ready 2/)
    const [release, releaseOther] = [terminals.hold('/another'), terminals.hold()]
    expect(terminals.write(id, 'echo "held ')).toBe(true)
    expect(terminals.write(id, '$((3 + 4))"\r')).toBe(true)
    release()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(outputOf(id)).not.toContain('held')
    releaseOther()
    await vi.waitFor(() => expect(outputOf(id)).toContain('held 7'), WAIT)
  })

  it('gives the program raw bytes as they are, also after a hold', async () => {
    create()
    const id = await open()
    await run(id, 'stty raw -echo; echo "ready $((1 + 1))"; head -c 7 | od -An -tx1; stty sane', /ready 2/)
    const release = terminals.hold()
    terminals.write(id, 'é')
    terminals.write(id, Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0xff]))
    release()
    await vi.waitFor(() => expect(outputOf(id)).toContain('c3 a9 1b 5b 4d 20 ff'), WAIT)
  })

  it('holds a terminal that is opened during the hold, but none of the project that opens', async () => {
    create()
    const release = terminals.hold('/another')
    const releaseOwn = terminals.hold(folder)
    const id = await open()
    terminals.write(id, 'echo "held $((3 + 4))"\r')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(outputOf(id)).not.toContain('held')
    release()
    await vi.waitFor(() => expect(outputOf(id)).toContain('held 7'), WAIT)
    releaseOwn()
  })

  it('closes a shell that only waits without a question', async () => {
    create()
    const id = await open()
    await run(id, 'echo "ready $((1 + 1))"', /ready 2/)
    expect(await terminals.close(id, false)).toEqual({ closed: true, left: [] })
  })

  it('reads the start of the shell again when it could not be read at first', async () => {
    create()
    stuck.noStart = true
    const [shown, idle] = [await open(), await open()]
    await run(idle, 'echo "ready $((1 + 1))"', /ready 2/)
    expect(await terminals.close(idle, false)).toMatchObject({ closed: false })
    stuck.noStart = false
    expect(await terminals.close(idle, false)).toEqual({ closed: true, left: [] })
    terminals.write(shown, 'sleep 309\r')
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'program', id: shown, program: 'sleep' }), WAIT)
  })

  it('says when the shell has ended, and closes the terminals of other projects only', async () => {
    create()
    const id = await open()
    terminals.write(id, 'exit 3\r')
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'exit', id, code: 3 }), WAIT)
    expect(terminals.count()).toBe(0)

    await open()
    expect(terminals.root()).toBe(folder)
    await terminals.closeAll(folder)
    expect(terminals.count()).toBe(1)
    await terminals.closeAll('/another')
    expect(terminals.count()).toBe(0)
  })

  it('says that a shell failed when a signal ended it, but not when it was closed', async () => {
    create()
    const killed = await open()
    terminals.write(killed, 'kill -9 $$\r')
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'exit', id: killed, code: 137 }), WAIT)
    const closed = await open()
    await run(closed, 'echo "ready $((1 + 1))"', /ready 2/)
    await terminals.close(closed, true)
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'exit', id: closed, code: 0 }), WAIT)
  })

  it('looks again after a program that ended while a slow list was made', async () => {
    let id = ''
    create({
      list: async () => {
        const all = await listPrograms()
        if (all?.some(({ name, tty }) => name === 'sleep' && tty !== null) && !outputOf(id).includes('done 2')) {
          // The list is out of date once the program has ended.
          await vi.waitFor(() => expect(outputOf(id)).toContain('done 2'), WAIT)
          await new Promise((resolve) => setTimeout(resolve, 300))
        }
        return all
      }
    })
    id = await open()
    await run(id, 'sleep 2; echo "done $((1 + 1))"', /done 2/)
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'program', id, program: 'sleep' }), WAIT)
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: 'program', id, program: null }), WAIT)
  })

  it('holds a program back while the window is behind, and loses nothing', async () => {
    const seen = { characters: 0 }
    let id = ''
    create({
      onEvent: (event) => {
        if (event.type === 'output') {
          seen.characters += event.text.length
        }
      }
    })
    id = await open()
    terminals.write(id, 'yes | head -c 6000000\r')
    await vi.waitFor(() => expect(seen.characters).toBeGreaterThan(500_000), WAIT)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const held = seen.characters
    expect(held).toBeLessThan(2_000_000)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(seen.characters).toBe(held)

    let shown = 0
    await vi.waitFor(() => {
      terminals.shown(id, seen.characters - shown)
      shown = seen.characters
      // Each line feed comes with a carriage return.
      expect(seen.characters).toBeGreaterThan(9_000_000)
    }, WAIT)
  })
})

describe('a terminal that cannot start', () => {
  const noShell = (): NodeJS.ProcessEnv => ({ SHELL: '/nowhere/fish', PATH: '', SystemRoot: 'C:\\Nowhere' })

  it('names a missing shell in plain words', async () => {
    create({ env: noShell })
    const started = await terminals.open(folder, SIZE)
    expect(started).toEqual({
      ok: false,
      error:
        process.platform === 'win32'
          ? 'Neither PowerShell nor the command prompt was found on this computer.'
          : 'Your shell /nowhere/fish was not found, or it cannot be started.'
    })
    expect(terminals.count()).toBe(0)
  })

  it('names a missing project folder', async () => {
    create()
    const missing = join(folder, 'gone')
    expect(await terminals.open(missing, SIZE)).toEqual({
      ok: false,
      error: `The project folder ${missing} was not found.`
    })
  })

  it.skipIf(process.platform === 'win32')('names a missing part of Carbonide, and why the system refused', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    create({ load: () => Promise.reject(new Error('Cannot find module')) })
    expect(await terminals.open(folder, SIZE)).toMatchObject({ ok: false, error: expect.stringMatching(/is missing/) })
    log.mockRestore()
    create({
      load: async () => () => {
        throw new Error('No more terminals.')
      }
    })
    expect(await terminals.open(folder, SIZE)).toEqual({
      ok: false,
      error: 'The shell /bin/sh could not be started. No more terminals.'
    })
  })

  it.skipIf(process.platform === 'win32')('does not start once its page or its project is closed', async () => {
    const spawn = vi.fn<Spawn>(
      () => ({ pid: 2 ** 30, onData: vi.fn(), onExit: vi.fn(), kill: vi.fn() }) as unknown as ReturnType<Spawn>
    )
    let loaded: (spawn: Spawn) => void = () => undefined
    create({ load: () => new Promise((resolve) => (loaded = resolve)), list: async () => [] })
    for (const except of [undefined, '/another']) {
      const starting = terminals.open(folder, SIZE)
      await terminals.closeAll(except)
      loaded(spawn)
      expect(await starting).toMatchObject({ ok: false })
    }
    expect(spawn).not.toHaveBeenCalled()

    const starting = terminals.open(folder, SIZE)
    await terminals.closeAll(folder)
    loaded(spawn)
    expect(await starting).toMatchObject({ ok: true })
  })

  it.skipIf(process.platform === 'win32')('refuses more terminals than the limit', async () => {
    const spawn: Spawn = () =>
      ({ pid: 2 ** 30, onData: vi.fn(), onExit: vi.fn(), kill: vi.fn() }) as unknown as ReturnType<Spawn>
    create({ load: async () => spawn, list: async () => [] })
    const started = await Promise.all(Array.from({ length: MAX_TERMINALS + 1 }, () => terminals.open(folder, SIZE)))
    expect(started.filter(({ ok }) => ok)).toHaveLength(MAX_TERMINALS)
    expect(started.find(({ ok }) => !ok)).toMatchObject({ error: expect.stringMatching(/Close one first/) })
  })
})
