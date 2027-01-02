#!/usr/bin/env node
// `npm run perf:editors`: measures how fast Carbonide and other editors open the same projects, from outside, and prints
// the tables. It needs a Mac with a screen. `docs/editor-speed.md` has the steps.
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, constants, cpSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, homedir, release, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { cleanEnvironment, EDITORS, findEditor, versionOf } from './compare/editors.mjs'
import { isRunning, listProcesses, memoryOf, processesOf, untilIdle } from './compare/processes.mjs'
import { countFiles, OTHER_PROJECT, SIZES, writeOtherProject, writeProject } from './compare/projects.mjs'
import { CASES, lastMapSteps, report } from './compare/report.mjs'
import { startScreen } from './compare/screen.mjs'
import { lineWith, measureMap, measureUse, openFolder, until } from './compare/trial.mjs'
import { wait } from './perf-host.mjs'

const USAGE = `Usage: npm run perf:editors -- [options]
  --editors ${Object.keys(EDITORS).join(',')}   only these
  --sizes ${Object.keys(SIZES).join(',')}              only these
  --repeats 5                              how often each case is measured
  --carbonide <path of Carbonide.app>      another one than the one in release/
  --prepare                                make the profiles of the other editors again`

function readOptions() {
  const { values } = parseArgs({
    options: {
      editors: { type: 'string', default: Object.keys(EDITORS).join() },
      sizes: { type: 'string', default: Object.keys(SIZES).join() },
      repeats: { type: 'string', default: '5' },
      carbonide: { type: 'string' },
      prepare: { type: 'boolean', default: false }
    }
  })
  const pick = (text, known) => {
    const names = text.split(',')
    const wrong = names.find((name) => !Object.hasOwn(known, name))
    if (wrong !== undefined) {
      throw new Error(`"${wrong}" is not known.`)
    }
    return [...new Set(names)]
  }
  const repeats = Number(values.repeats)
  if (!Number.isInteger(repeats) || repeats < 1) {
    throw new Error('--repeats needs a whole number.')
  }
  return { ...values, repeats, editors: pick(values.editors, EDITORS), sizes: pick(values.sizes, SIZES) }
}

let options
try {
  options = readOptions()
} catch (error) {
  console.error(`${error.message}\n\n${USAGE}`)
  process.exit(1)
}
if (process.platform !== 'darwin') {
  console.error('This only works on macOS, because it reads the screen and uses the mouse there.')
  process.exit(1)
}

/** A short path, because VS Code makes a socket in its profile, and macOS allows no long path for one. */
const base = join(homedir(), 'Library/Caches/carbonide-compare')
/** Every profile is used at this path, so nothing in it can point to another copy. */
const live = join(base, 'run')
const profiles = join(base, 'profiles')
const opened = join(base, 'opened')
const projects = join(base, 'projects')
const results = join(base, 'results')

const copyProfile = (from, to) => {
  rmSync(to, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  cpSync(from, to, { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true })
}
const newProfile = () => {
  rmSync(live, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  mkdirSync(live, { recursive: true })
}

let screen = null
/** What runs now, so that it never stays open after this script. */
let current = null

function stopNow(of) {
  for (const { pid } of processesOf(listProcesses(), of)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // It is gone already.
    }
  }
}
process.on('exit', () => {
  screen?.stop()
  if (current) {
    stopNow(current)
  }
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => process.exit(1))
}

/** Starts an editor with the profile in `live`. `from` is the moment before that. */
function launch(editor, project) {
  editor.seed(live, { project, known: knownProjects })
  const log = openSync(join(base, `${editor.id}.log`), 'w')
  const from = Date.now()
  const child = spawn(editor.program, editor.args(live, project), { env: cleanEnvironment(process.env), stdio: ['ignore', log, log], cwd: homedir() })
  closeSync(log)
  const ended = new Promise((done) => {
    child.once('exit', done)
    child.once('error', done)
  })
  current = { pid: child.pid, app: editor.app, profile: live }
  return { from, ended, of: current }
}

/** Closes an editor like its user does. */
async function quit({ of, ended }) {
  await screen.command('quit', { pid: of.pid })
  const isClosed = await Promise.race([ended.then(() => true), wait(20_000).then(() => false)])
  if (isClosed) {
    await wait(1000)
  }
  // Also what stayed behind, because the next start must not find it.
  stopNow(of)
  current = null
  await wait(1000)
}

/** Waits until the project is on the screen and the editor has nothing left to do, such as saving. Says whether the project was seen. */
async function settle(app, name, limitMs) {
  const window = await until(screen, (look) => lineWith(look, name), { from: app.from, limitMs })
  if (!(await untilIdle(app.of, { limitMs }))) {
    console.log(`  The editor was never idle after it was started with ${name}.`)
  }
  return window !== null
}

/** Keeps what is on the screen. It is only there to find out why, so the measurements go on without it. */
async function takePicture(name) {
  spawn('screencapture', ['-x', join(results, `${name}-${Date.now()}.png`)], { stdio: 'ignore' }).on('error', () => undefined)
  await wait(1000)
}

/**
 * Every editor opens the other project once, so no first open also has to make the profile. That start can ask for an
 * account or download something, and a person does that once. Carbonide asks nothing, so it starts alone in each run.
 */
async function prepare(editor, other) {
  const saved = join(profiles, editor.id)
  const note = join(profiles, `${editor.id}.version`)
  if (!editor.isReady && !options.prepare && existsSync(saved) && existsSync(note) && readFileSync(note, 'utf8') === editor.version) {
    return
  }
  newProfile()
  if (editor.isReady) {
    console.log(`${editor.name}: opening ${OTHER_PROJECT} once with a new profile`)
    await screen.command('watch')
    const app = launch(editor, other)
    if (!(await settle(app, OTHER_PROJECT, SIZES.small.limitMs))) {
      console.log('  The project was not seen on the screen, so the first open may also have to make the profile.')
    }
    await quit(app)
  } else {
    console.log(`
${editor.name} opens now with a new profile. Please do this once:
  1. Close what it shows at first. Sign in only when it does not go on without that.
     Import nothing, add no extensions and change no settings.
  2. Make sure that the file tree of ${OTHER_PROJECT} is open.
  3. Open warmup.ts, go to its last line, click otherCall and press F12. Wait and try again until target.ts opens.
     The editor may have to download a language server for that.
  4. Close both files, and quit ${editor.name} with Cmd+Q. This script goes on then.`)
    const app = launch(editor, other)
    const end = await app.ended
    await wait(1000)
    stopNow(app.of)
    current = null
    if (end instanceof Error) {
      throw new Error(`${editor.name} could not be started: ${end.message}`)
    }
  }
  copyProfile(live, saved)
  writeFileSync(note, editor.version)
}

/** Brings an editor with the other project to the front. Gives what went wrong, or null. */
async function setUpRunning(app, limitMs) {
  if (!(await settle(app, OTHER_PROJECT, limitMs))) {
    return 'the other project was not seen on the screen'
  }
  try {
    await screen.command('activate', { pid: app.of.pid })
  } catch (error) {
    return error.message
  }
  await wait(500)
  return null
}

/** One start of an editor, in one of the cases. It has only a `problem` when the case could not begin as it should. */
async function trial(editor, { size, project, other, name, measure }) {
  const { limitMs, name: projectName } = SIZES[size]
  copyProfile(name === 'first' ? join(profiles, editor.id) : join(opened, `${editor.id}-${size}`), live)
  await screen.command('watch')
  const app = launch(editor, name === 'running' ? other : project)
  let { from } = app
  if (name === 'running') {
    const problem = await setUpRunning(app, limitMs)
    if (problem) {
      await takePicture(`${editor.id}-${size}-${name}`)
      await quit(app)
      return { problem }
    }
    from = await openFolder(screen, project)
  }
  const { isComplete, ...times } = await measure(screen, { from, project: projectName, limitMs, asksDefinition: !editor.hasMap })
  const isIdle = await untilIdle(app.of, { limitMs })
  const memory = memoryOf(app.of)
  if (!isComplete) {
    await takePicture(`${editor.id}-${size}-${name}`)
  }
  const steps = editor.hasMap ? lastMapSteps(readFileSync(join(base, `${editor.id}.log`), 'utf8'), projectName) : []
  await quit(app)
  return { ...times, isIdle, memory, steps }
}

/** All times of one case. Carbonide starts twice, because an open file covers its map. */
async function measureCase(editor, where) {
  const about = { editor: editor.id, size: where.size, case: where.name }
  if (where.name !== 'first' && !existsSync(join(opened, `${editor.id}-${where.size}`))) {
    return { ...about, problem: 'the project was not seen on the screen when it was opened once before' }
  }
  const used = await trial(editor, { ...where, measure: measureUse })
  const map = editor.hasMap && !used.problem ? await trial(editor, { ...where, measure: measureMap }) : null
  const problem = used.problem ?? map?.problem
  if (problem) {
    return { ...about, problem }
  }
  return {
    ...about,
    ...used,
    ...(map && { understood: map.understood, error: Math.max(used.error, map.error), isIdle: used.isIdle && map.isIdle, steps: map.steps })
  }
}

let knownProjects = []

async function main() {
  const found = options.editors.map((id) => findEditor(id, { named: id === 'carbonide' && options.carbonide ? resolve(options.carbonide) : undefined }))
  const missing = options.editors.filter((_, index) => found[index] === null).map((id) => EDITORS[id].name)
  const editors = found.filter(Boolean)
  if (missing.length > 0) {
    console.log(`Not installed, so not measured: ${missing.join(', ')}`)
  }
  if (editors.length === 0) {
    throw new Error('None of the editors is installed. Make Carbonide with `npm run dist`.')
  }
  const busy = editors.filter(({ app }) => isRunning(app))
  if (busy.length > 0) {
    throw new Error(`Quit ${busy.map(({ name }) => name).join(', ')} first. Each editor is measured from its start.`)
  }

  mkdirSync(results, { recursive: true })
  screen = await startScreen(base)
  // As long as this script runs, so the screen stays on.
  spawn('caffeinate', ['-dims', '-w', String(process.pid)], { stdio: 'ignore' }).on('error', () => undefined)

  for (const folder of [projects, opened]) {
    rmSync(folder, { recursive: true, force: true })
    mkdirSync(folder, { recursive: true })
  }
  const real = realpathSync(projects)
  const other = writeOtherProject(real)
  const paths = Object.fromEntries(options.sizes.map((size) => [size, writeProject(real, size)]))
  knownProjects = [other, ...Object.values(paths)]

  for (const editor of editors) {
    await prepare(editor, other)
  }
  console.log('\nFrom now on, do not touch the mouse or the keyboard until the tables are here. Ctrl+C stops everything.\n')

  const computer = `${cpus()[0]?.model.trim()}, ${cpus().length} threads, ${Math.round(totalmem() / 1024 ** 3)} GB of memory, macOS ${execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim()} (Darwin ${release()}).`
  const startedAt = new Date().toISOString()
  const file = join(results, startedAt.replace(/\W/g, '-'))
  const result = {
    startedAt,
    computer,
    repeats: options.repeats,
    missing,
    editors: editors.map(({ id, name, version, understood }) => ({ id, name, version, understood })),
    sizes: options.sizes.map((id) => ({ id, files: countFiles(paths[id]) })),
    rows: []
  }

  for (const size of options.sizes) {
    const project = paths[size]
    for (const editor of editors) {
      // Not measured. It leaves the saved data for the second open, and the files of every editor are in memory after it.
      console.log(`${editor.name}, ${size}: opening it once before`)
      copyProfile(join(profiles, editor.id), live)
      await screen.command('watch')
      const app = launch(editor, project)
      const isOpen = await settle(app, SIZES[size].name, SIZES[size].limitMs)
      if (!isOpen) {
        console.log('  The project was not seen on the screen, so only the first open is measured.')
        await takePicture(`${editor.id}-${size}-before`)
      }
      await quit(app)
      if (isOpen) {
        copyProfile(live, join(opened, `${editor.id}-${size}`))
      }
    }
    for (let round = 0; round < options.repeats; round += 1) {
      // Another editor is the first one in each round, so none always has the coolest computer.
      const order = editors.map((_, index) => editors[(index + round) % editors.length])
      for (const name of Object.keys(CASES)) {
        for (const editor of order) {
          const row = await measureCase(editor, { size, project, other, name })
          result.rows.push({ round, ...row })
          writeFileSync(`${file}.json`, `${JSON.stringify(result, null, 2)}\n`)
          const text = (ms) => (ms === null ? 'not reached' : `${(ms / 1000).toFixed(2)} s`)
          const outcome = row.problem ? `left out, because ${row.problem}` : `window ${text(row.window)}, files ${text(row.files)}, understood ${text(row.understood)}, ${row.memory ?? '?'} MB`
          console.log(`${editor.name}, ${size}, ${CASES[name].toLowerCase()}, ${round + 1} of ${options.repeats}: ${outcome}`)
        }
      }
    }
  }

  const changed = editors.filter(({ app, version }) => versionOf(app) !== version)
  const text = report(result)
  writeFileSync(`${file}.md`, text)
  console.log(`\n${text}`)
  if (changed.length > 0) {
    console.log(`${changed.map(({ name }) => name).join(', ')} updated itself meanwhile, so measure again.`)
  }
  console.log(`The tables and every single time are in ${file}.md and ${file}.json`)
  console.log(`For the steps of Carbonide: npm run perf -- <project>. The projects are in ${real}`)
}

try {
  await main()
  process.exit()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}
