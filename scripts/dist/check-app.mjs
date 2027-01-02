#!/usr/bin/env node
/**
 * `npm run dist:check`: opens the packaged app, not the code, and uses it like a new user on a computer without agents.
 * Without arguments it takes what `npm run dist` made. Any other program, such as an installed one, can be named.
 * With `--large` it opens a large project instead, and says how long the window stood still.
 */
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeLargeProject } from '../large-project.mjs'
import { RELEASE_FOLDER, SAMPLE_FOLDER } from './config.mjs'
import { connect, until } from './devtools.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const isWindows = process.platform === 'win32'
const isMac = process.platform === 'darwin'
/** Only the shell files of the test user know the folder of this program, as with one from a version manager. */
const PROGRAM = 'carbonide-check'
const PROGRAM_SAYS = 'found-through-the-shell'
const TESTS_SAY = 'the sample tests ran'
/** The pages that the map of the sample must show. The file is written by hand. */
const SAMPLE_PAGES = JSON.parse(readFileSync(join(root, `${SAMPLE_FOLDER}.expected.json`), 'utf8')).pages.map(({ page }) => page).sort()
/** What an app needs to reach the screen. Anything else of this computer, such as a key of an agent, stays out. */
const SCREEN = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'TMPDIR', 'LANG']
const AGENT = /^(?:claude|codex|cursor|agent)(?:\.(?:exe|cmd|ps1))?$/i

/** In WSL a shell can lack the values for the screen of Windows. `scripts/launch.mjs` looks in the same places. */
function screen() {
  const kept = Object.fromEntries(SCREEN.filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
  const [shared, own, runtime] = ['/mnt/wslg/.X11-unix/X0', '/tmp/.X11-unix/X0', '/mnt/wslg/runtime-dir']
  if (process.platform !== 'linux' || kept.DISPLAY || kept.WAYLAND_DISPLAY) {
    return kept
  }
  if (existsSync(shared) && existsSync(own) && statSync(shared).ino === statSync(own).ino) {
    return { ...kept, DISPLAY: ':0' }
  }
  if (existsSync(join(runtime, 'wayland-0'))) {
    return { ...kept, XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: 'wayland-0' }
  }
  throw new Error('There is no screen to open the app on. Without one, use `xvfb-run --auto-servernum npm run dist:check`.')
}

/** The AppImage is the download itself. The other systems have the app next to theirs, not installed. */
function builtApps() {
  const folder = join(root, RELEASE_FOLDER)
  const found = (existsSync(folder) ? readdirSync(folder) : []).flatMap((name) => {
    if (isMac) {
      return /^mac/.test(name) ? [join(folder, name, 'Carbonide.app/Contents/MacOS/Carbonide')] : []
    }
    if (isWindows) {
      return name === 'win-unpacked' ? [join(folder, name, 'Carbonide.exe')] : []
    }
    return name.endsWith('.AppImage') ? [join(folder, name)] : name === 'linux-unpacked' ? [join(folder, name, 'carbonide')] : []
  })
  const apps = found.filter((file) => existsSync(file))
  if (apps.length === 0) {
    throw new Error('There is no packaged app. Run `npm run dist` first.')
  }
  return apps
}

/** A home folder and an environment like those of an app that was opened from the Finder or a menu. */
function newUser(folder) {
  const [home, bin, projects] = ['home', 'bin', 'projects'].map((name) => join(folder, name))
  for (const path of [home, bin, projects]) {
    mkdirSync(path)
  }
  if (isWindows) {
    writeFileSync(join(bin, `${PROGRAM}.cmd`), `@echo ${PROGRAM_SAYS}\r\n`)
    const withoutAgents = (process.env.PATH ?? '').split(delimiter).filter((entry) => {
      try {
        return entry && !readdirSync(entry).some((name) => AGENT.test(name))
      } catch {
        return false
      }
    })
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^path$|KEY|TOKEN|SECRET|PASSWORD|CSC|ELECTRON/i.test(name)))
    return { env: { ...env, PATH: [bin, ...withoutAgents].join(delimiter) }, data: join(folder, 'data'), projects }
  }
  writeFileSync(join(bin, PROGRAM), `#!/bin/sh\necho ${PROGRAM_SAYS}\n`)
  chmodSync(join(bin, PROGRAM), 0o755)
  // Single links, because an agent can be in the same folder as Node.
  const node = dirname(process.execPath)
  symlinkSync(process.execPath, join(bin, 'node'))
  symlinkSync(realpathSync(join(node, 'npm')), join(bin, 'npm'))
  const shell = isMac ? '/bin/zsh' : '/bin/bash'
  writeFileSync(join(home, isMac ? '.zprofile' : '.bash_profile'), `echo "Welcome"\nexport PATH="${bin}:$PATH"\n`)
  const env = { ...screen(), HOME: home, USER: 'check', SHELL: shell, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
  // Linux finds the folder of the user data from here, as for a real user. The name of the folder must never change.
  return isMac
    ? { env, data: join(folder, 'data'), projects }
    : { env: { ...env, XDG_CONFIG_HOME: join(home, '.config') }, data: join(home, '.config', 'Carbonide'), projects }
}

function start(program, { env, data }) {
  const wayland = env.DISPLAY ? [] : ['--ozone-platform=wayland']
  const own = process.platform === 'linux' ? wayland : [`--user-data-dir=${data}`]
  const child = spawn(program, ['--remote-debugging-port=0', ...own], { env, detached: !isWindows, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', (text) => {
      output += text
    })
  }
  const exited = new Promise((resolveExit) => {
    child.once('exit', resolveExit)
    child.once('error', resolveExit)
  })
  return {
    output: () => output,
    exited,
    /** The program itself. The start script of an AppImage can add `--no-sandbox`, which Node does not know. */
    program: () => (process.platform === 'linux' ? realpathSync(`/proc/${child.pid}/exe`) : program),
    window: async () => {
      const address = until('the app to start', () => /DevTools listening on (ws:\S+)/.exec(output)?.[1], 60_000)
      const closed = exited.then(() => {
        throw new Error('The app closed before it showed a window.')
      })
      return Promise.race([address.then(connect), closed])
    },
    /** Closes the app like its user would. On macOS an app stays open without a window, so there it is asked to quit. */
    quit: async (window) => {
      if (isMac) {
        child.kill('SIGTERM')
      } else {
        await window.quit()
      }
      await until('the app to close', () => Promise.race([exited.then(() => true), new Promise((next) => setTimeout(next, 100))]))
    },
    kill: () => {
      try {
        if (isWindows) {
          spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'])
        } else {
          process.kill(-child.pid, 'SIGKILL')
        }
      } catch {
        // It is gone already.
      }
    }
  }
}

/** `src/host/adapters/child.ts` starts the app as Node, with a file inside of the archive. */
async function checkNode(program, env) {
  const asNode = { ...env, ELECTRON_RUN_AS_NODE: '1' }
  const resources = isMac ? join(dirname(program), '../Resources') : join(dirname(program), 'resources')
  const script = join(resources, 'app.asar/out/main/index.js')
  const ran = spawnSync(program, ['-e', 'process.stdout.write(`node ${require("fs").existsSync(process.argv[1])}`)', script], {
    env: asNode,
    encoding: 'utf8',
    timeout: 20_000
  })
  if (ran.stdout !== 'node true') {
    throw new Error(`The app does not start as Node: ${ran.stdout}${ran.stderr}`)
  }
}

const buttonNamed = (name) => {
  const buttons = [...document.querySelectorAll('button, [role="tab"]')]
  const button = buttons.find((entry) => (entry.getAttribute('aria-label') ?? entry.textContent).trim() === name)
  button?.click()
  return Boolean(button)
}

async function checkApp(program) {
  // The native one also writes out the short names of Windows, such as RUNNER~1.
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'carbonide-check-')))
  const user = newUser(folder)
  // The sample goes into this folder, and not into the home of whoever runs the check.
  mkdirSync(user.data, { recursive: true })
  const settings = join(user.data, 'carbonide-state.json')
  writeFileSync(settings, JSON.stringify({ newProjectsFolder: user.projects }))
  let app = start(program, user)
  let window = null
  const done = (text) => console.log(`  ok  ${text}`)
  try {
    window = await app.window()
    await until('the window to show', () => window.run(() => document.visibilityState === 'visible' && document.querySelector('.start-screen__agents') !== null))
    if (!window.url.includes('app.asar')) {
      throw new Error(`This is not the packaged app: ${window.url}`)
    }
    done('the window shows')

    const agents = await until('the agents', () =>
      window.run(() => {
        const rows = [...document.querySelectorAll('.start-agent')].map((row) => row.textContent)
        return rows.length === 3 && rows.every((row) => !row.includes('Checking')) ? rows : null
      })
    )
    if (!agents.every((row) => row.includes('Not added'))) {
      throw new Error(`The missing agents do not show as not added: ${agents.join(', ')}`)
    }
    done('the missing agents show as not added')

    await until('the sample project', () => window.run(buttonNamed, 'Try the sample project'))
    const pages = await until('the pages on the map', () => window.run(() => {
      const addresses = [...document.querySelectorAll('.page-card__head')].map((head) => head.title)
      return addresses.length > 0 ? addresses.sort() : null
    }))
    if (pages.join('\n') !== SAMPLE_PAGES.join('\n')) {
      throw new Error(`The map shows the pages ${pages.join(', ')}, but the sample has ${SAMPLE_PAGES.join(', ')}.`)
    }
    const sample = join(user.projects, basename(SAMPLE_FOLDER))
    if (!existsSync(join(sample, 'package.json'))) {
      throw new Error(`The sample project was not copied to ${sample}.`)
    }
    done(`the sample project opens on the map, with all of its ${pages.length} pages`)

    // The app offers its files for agents in a new project.
    await until('the question about the brief skills', () => window.run(buttonNamed, 'Not now'))
    const chat = await until('the chat', () => window.run(() => document.querySelector('.chat-rail__notice')?.textContent))
    if (!chat.includes('No agent is added yet.')) {
      throw new Error(`The chat does not say that no agent is added: ${chat}`)
    }
    done('the chat says that no agent is added')

    await window.run(() => {
      window.checkOutput = ''
      window.carbonide.terminal.onEvent((event) => {
        if (event.type === 'output') {
          window.checkTerminal = event.id
          window.checkOutput += event.text
        }
      })
    })
    await window.run(() => {
      if (!document.querySelector('.ui-console')?.checkVisibility()) {
        document.querySelector('.title-bar__panels [aria-label*="ottom panel"]')?.click()
      }
    })
    await until('the Terminal tab', () => window.run(buttonNamed, 'Terminal'))
    await until('a terminal', () => window.run(() => {
      if (!window.checkTerminal) {
        ;[...document.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Start a terminal')?.click()
      }
      return window.checkTerminal
    }))
    await window.run((line) => window.carbonide.terminal.write(window.checkTerminal, line), `${PROGRAM}\r`)
    await until('the command in the terminal', () => window.run((text) => window.checkOutput.includes(text), PROGRAM_SAYS))
    done('a terminal runs a program that only the shell of the user knows')

    const manifest = join(sample, 'package.json')
    const content = JSON.parse(readFileSync(manifest, 'utf8'))
    writeFileSync(manifest, JSON.stringify({ ...content, scripts: { test: `node -e "console.log('${TESTS_SAY}')"` } }, null, 2))
    await until('the Tests tab', () => window.run(buttonNamed, 'Tests'))
    await until('the button that runs the tests', () => window.run(() => {
      const button = [...document.querySelectorAll('.tests-panel button')].find((entry) => entry.textContent.trim() === 'Run tests')
      if (!button || button.disabled) {
        return false
      }
      button.click()
      return true
    }))
    const tested = await until('the tests', () => window.run(async (path) => {
      const { run } = await window.carbonide.tests.get(path)
      return run && run.status !== 'running' ? run : null
    }, sample), 60_000)
    if (tested.status !== 'passed' || !tested.output.includes(TESTS_SAY)) {
      throw new Error(`The tests of the sample did not run: ${JSON.stringify(tested)}`)
    }
    done('the Tests tab runs the tests')

    const added = await window.run(async (path) => {
      const { folder: opened, changes } = await window.carbonide.skills.check(path)
      return window.carbonide.skills.add(path, opened, changes.map(({ path: file, action, hash }) => ({ path: file, action, hash })))
    }, sample)
    const briefs = spawnSync(process.execPath, [join(sample, '.carbon/skills/update/scripts/briefs.mjs'), 'status', 'app/page.tsx'], { cwd: sample, encoding: 'utf8' })
    if (!added.ok || briefs.status !== 0) {
      throw new Error(`The script for the briefs does not run: ${JSON.stringify(added)} ${briefs.stderr}`)
    }
    done('the script for the briefs runs in the project')

    const picture = join(root, RELEASE_FOLDER, `check-${process.platform}-${process.arch}-${basename(program).replace(/\W+/g, '-')}.png`)
    mkdirSync(dirname(picture), { recursive: true })
    writeFileSync(picture, await window.screenshot())

    await app.quit(window)
    app = start(program, user)
    window = await app.window()
    await until('the project after a restart', () => window.run(() => document.querySelectorAll('.react-flow__node').length))
    if (JSON.parse(readFileSync(settings, 'utf8')).newProjectsFolder !== user.projects) {
      throw new Error('The settings changed after a restart.')
    }
    done('the project and the settings are still there after a restart')

    // While the app is open, because the files of an AppImage are gone afterwards.
    await checkNode(app.program(), user.env)
    done('the app starts as Node for agent processes')
    await app.quit(window)
  } catch (error) {
    const page = await window?.run(() => document.body.innerText).catch(() => '')
    console.error(`\nThe app printed:\n${app.output().slice(-4000)}\n\nThe window showed:\n${(page ?? '').slice(0, 2000)}\n`)
    throw error
  } finally {
    app.kill()
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}

/**
 * Opens a made-up project with about 1,600 code files and changes one of them. Says how long the window stood still from
 * then until three seconds after each map, so the drawing counts too.
 */
async function checkLarge(program) {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'carbonide-check-')))
  const user = newUser(folder)
  const project = await makeLargeProject(join(user.projects, 'large'))
  mkdirSync(user.data, { recursive: true })
  writeFileSync(join(user.data, 'carbonide-state.json'), JSON.stringify({ recentProjects: [project] }))
  const app = start(program, user)
  const measure = async (window, what, begin, line) => {
    await window.run(() => {
      window.checkWaits = []
      let last = performance.now()
      const beat = () => {
        const now = performance.now()
        window.checkWaits.push(now - last)
        last = now
      }
      window.checkTimer = setInterval(beat, 5)
    })
    const before = app.output().length
    await begin()
    await until(what, () => app.output().slice(before).includes(line), 120_000)
    await new Promise((next) => setTimeout(next, 3000))
    const waits = await window.run(() => {
      clearInterval(window.checkTimer)
      return window.checkWaits.filter((ms) => ms > 50).map(Math.round)
    })
    console.log(`  ok  ${what}. The window stood still for at most ${Math.max(0, ...waits)} ms (each time over 50 ms: ${waits.join(', ') || 'none'})`)
  }
  try {
    const window = await app.window()
    await until('the recent project', () => window.run(() => document.querySelector('button.start-recent') !== null))
    await new Promise((next) => setTimeout(next, 2000))
    await measure(window, 'the large project opens', () => window.run(() => document.querySelector('button.start-recent').click()), 'Shown in the window')
    const page = join(project, 'app/page.tsx')
    await measure(window, 'the map changes with a file', () => writeFileSync(page, `${readFileSync(page, 'utf8')}\n// Changed\n`), 'Read large again')
    if (/The thread that reads the code/.test(app.output())) {
      throw new Error('The thread that reads the code failed.')
    }
    await app.quit(window)
    console.log(app.output().split('\n').filter((line) => /^\[(?:map|memory)\]/.test(line)).map((line) => `      ${line}`).join('\n'))
  } catch (error) {
    console.error(`\nThe app printed:\n${app.output().slice(-4000)}\n`)
    throw error
  } finally {
    app.kill()
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}

try {
  const LARGE = '--large'
  const args = process.argv.slice(2)
  const named = args.filter((arg) => arg !== LARGE).map((path) => resolve(path))
  for (const program of named.length > 0 ? named : builtApps()) {
    console.log(`Checking ${program}`)
    await (args.includes(LARGE) ? checkLarge(program) : checkApp(program))
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}
