// The speed test with 10,000 files and the goals for it. `npm run perf -- --huge` runs it.
import { execFileSync, fork } from 'node:child_process'
import { mkdirSync, readdirSync, statSync } from 'node:fs'
import { cpus, platform, release, totalmem } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAX_STEPS, openSavedMap } from './affected.mjs'
import { HUGE_PROJECT, HUGE_PROJECT_FILES, writeHugeProject } from './huge-project.mjs'
import { buildHost, builtModule, loadHost, middle, wait } from './perf-host.mjs'

export const GOALS = { secondOpen: 2000, update: 1000 }
/** How often the app is started again after the first open. */
const STARTS = 2
/** The watcher does not take a file for a new one when it is older than this. */
const SETTLED_MS = 4000
const QUESTIONS = 20
const CHANGES = {
  'a file that one page uses': HUGE_PROJECT.usedByOnePage,
  'a file that nearly all pages use': HUGE_PROJECT.usedByNearlyAllPages
}

const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`

/** Each start of the app is a process of its own, so it has no warm code and no memory of the one before. */
function runStage(stage, project, maps) {
  return new Promise((done, failed) => {
    let result = null
    const child = fork(fileURLToPath(import.meta.url), [stage, project, maps], { env: { ...process.env, NODE_NO_WARNINGS: '1' } })
    child.on('message', (message) => {
      result = message
    })
    // Before the temporary folder is removed, so the child does not write into it again.
    const stop = () => child.kill()
    process.prependListener('exit', stop)
    child.on('error', failed)
    child.on('exit', (code) => {
      process.off('exit', stop)
      return code === 0 && result ? done(result) : failed(new Error(`The part "${stage}" failed.`))
    })
  })
}

async function stageMain(stage, project, folder) {
  const start = await loadHost(folder)
  const app = start({ folder, isWatching: true, write: () => undefined })
  // The app also starts its background process before a project opens.
  await wait(500)
  const rows = [{ name: stage === 'first' ? 'First open' : 'Second open', ...(await app.measure(() => app.open(project))) }]
  if (stage !== 'first') {
    // The first change after a start also loads what was remembered, so each file is the first one once.
    const names = Object.keys(CHANGES)
    for (const [index, name] of (Number(stage) % 2 === 0 ? names : names.toReversed()).entries()) {
      const measured = await app.measure(async () => app.change(project, CHANGES[name], `\n// Change ${stage}-${index}\n`))
      rows.push({ name, isFirst: index === 0, ...measured })
    }
  }
  await app.stop()
  await new Promise((sent) => process.send(rows, sent))
  process.exit()
}

function print({ name, isFirst, took, steps, memory, peak, savedAfter }) {
  console.log(`${name}${isFirst ? ', as the first change after the start' : ''}: ${seconds(took)}`)
  console.log(`  ${steps.map(([step, ms]) => `${step} ${seconds(ms)}`).join(', ')}`)
  console.log(`  ${savedAfter === null ? 'not saved again' : `saved ${seconds(savedAfter)} after the map`}, memory ${memory} MB, ${peak} MB at most`)
}

function printGoal(name, limit, values) {
  const worst = Math.max(...values)
  console.log(`${name}, under ${seconds(limit)}: ${worst < limit ? 'met' : 'NOT met'} on this computer, slowest ${seconds(worst)} (${values.map(seconds).join(', ')})`)
}

export async function measureHuge(temp) {
  const processors = cpus()
  console.log(`Computer: ${processors[0]?.model.trim()}, ${processors.length} threads, ${Math.round(totalmem() / 1024 ** 3)} GB of memory, ${platform()} ${release()}, Node ${process.version}`)
  const project = join(temp, 'huge')
  const maps = join(temp, 'huge-maps')
  mkdirSync(maps)
  writeHugeProject(project)
  // Real projects are in git, and the app asks git on each open and each update. The index is enough for that.
  execFileSync('git', ['init', '--quiet'], { cwd: project })
  execFileSync('git', ['-c', 'core.safecrlf=false', 'add', '--all'], { cwd: project })
  const madeAt = performance.now()
  console.log(`Made a project with ${HUGE_PROJECT_FILES.toLocaleString('en-US')} files\n`)
  await buildHost()
  await wait(Math.max(0, SETTLED_MS - (performance.now() - madeAt)))

  const rows = []
  for (const stage of ['first', ...Array.from({ length: STARTS }, (_, index) => String(index))]) {
    const measured = await runStage(stage, project, maps)
    measured.forEach(print)
    rows.push(...measured)
  }

  const { EDGE_KINDS, NODE_KINDS } = await builtModule('graph')
  const path = join(maps, readdirSync(maps).find((name) => name.endsWith('.db')))
  console.log(`\nSize of the saved map: ${(statSync(path).size / 1024 ** 2).toFixed(1)} MB`)
  const times = []
  let answer
  for (let index = 0; index < QUESTIONS; index += 1) {
    const startedAt = performance.now()
    const map = openSavedMap(path, { edgeKinds: EDGE_KINDS, nodeKinds: NODE_KINDS })
    answer = map.affects(HUGE_PROJECT.askedFunction)
    map.close()
    times.push(performance.now() - startedAt)
  }
  console.log(
    `What ${HUGE_PROJECT.askedFunction.name} affects, up to ${MAX_STEPS} steps away: ${answer.functions.length} functions and ${answer.pages.length} pages, ` +
      `first answer ${times[0].toFixed(1)} ms, middle of ${QUESTIONS} ${middle(times).toFixed(1)} ms, slowest ${Math.max(...times).toFixed(1)} ms`
  )

  console.log('\nGoals:')
  const timesOf = (name) => rows.filter((row) => row.name === name).map(({ took }) => took)
  console.log(`First open, no goal yet: ${timesOf('First open').map(seconds).join(', ')}`)
  printGoal('Second open', GOALS.secondOpen, timesOf('Second open'))
  Object.keys(CHANGES).forEach((name) => printGoal(`Update after ${name}`, GOALS.update, timesOf(name)))
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  const [stage, project, maps] = process.argv.slice(2)
  await stageMain(stage, project, maps)
}
