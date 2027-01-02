#!/usr/bin/env node
// Opens a project in the background process of the app, without a window, and prints how long each step takes, also after
// a change of one file, and how long that process could not answer. It only reads the files of the project. What it saves
// and changes is a copy in a temporary folder.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { makeLargeProject } from './large-project.mjs'
import { buildHost, builtModule, loadHost, middle, wait } from './perf-host.mjs'
import { measureHuge } from './perf-huge.mjs'

const MADE_UP = '--made-up'
/** Ten thousand files, with goals for the times. */
const HUGE = '--huge'
/** Measures what the thread changes: each open is done with and without it, one after the other. */
const COMPARE = '--compare'
const args = process.argv.slice(2)
const isHuge = args.length === 1 && args[0] === HUGE
const [path, changedFile, ...rest] = args.filter((arg) => arg !== COMPARE)
if (!isHuge && (!path || rest.length > 0 || (path !== MADE_UP && !existsSync(path)))) {
  console.error(`Usage: npm run perf -- <folder of a Next.js project, or ${MADE_UP}> [file to change] [${COMPARE}]`)
  console.error(`       npm run perf -- ${HUGE}`)
  process.exit(1)
}

const temp = mkdtempSync(join(tmpdir(), 'carbonide-perf-'))
// This also runs after process.exit, which a finally does not.
// It tries again for a moment, because a process that was just stopped can still have written a file.
process.on('exit', () => rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
// Ctrl+C alone would end Node without that.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => process.exit(1))
}

if (isHuge) {
  await measureHuge(temp)
  process.exit()
}

await buildHost()
const start = await loadHost(temp)
const { inventory } = await builtModule('discover')
const project = path === MADE_UP ? await makeLargeProject(join(temp, 'made-up')) : resolve(path)

async function compare() {
  const results = new Map()
  const add = (name, { took, longest }) => {
    const before = results.get(name) ?? { took: [], longest: [] }
    results.set(name, { took: [...before.took, took], longest: [...before.longest, longest] })
  }
  for (let round = 0; round < 2; round += 1) {
    const hosts = [false, true].map((hasThread) => ({ name: hasThread ? 'with the thread' : 'without it', app: start({ hasThread, write: () => undefined }) }))
    // The app also starts its background process before a project opens.
    await wait(500)
    for (const { name, app } of round % 2 === 0 ? hosts : hosts.toReversed()) {
      add(`First open, ${name}`, await app.measure(() => app.open(project)))
    }
    for (let index = 0; index < 12; index += 1) {
      for (const { name, app } of (round + index) % 2 === 0 ? hosts : hosts.toReversed()) {
        await app.close()
        add(`Second open, ${name}`, await app.measure(() => app.open(project), 200))
      }
    }
    await Promise.all(hosts.map(({ app }) => app.stop()))
  }
  for (const [name, { took, longest }] of [...results].sort(([left], [right]) => (left < right ? -1 : 1))) {
    console.log(
      `${name}: ${middle(took).toFixed(0)} ms, longest time without an answer ${Math.max(...longest).toFixed(0)} ms (${took.map((ms) => ms.toFixed(0)).join(', ')})`
    )
  }
}

async function measureAll() {
  const app = start()
  // The app also starts its background process before a project opens.
  await wait(500)
  await app.measure(() => app.open(project))
  await app.close()
  console.log('\nThe second open:')
  await app.measure(() => app.open(project), 200)

  const copy = join(temp, basename(project) === 'made-up' ? 'changed' : basename(project))
  const { files } = inventory(project)
  for (const file of files) {
    mkdirSync(dirname(join(copy, file)), { recursive: true })
    copyFileSync(join(project, file), join(copy, file))
  }
  console.log('\nA copy, to change it:')
  await app.measure(() => app.open(copy))
  const changed = changedFile ?? files.find((file) => /(^|\/)page\.[jt]sx?$/.test(file)) ?? files[0]
  // The first one also warms up the code of Carbonide.
  for (const name of ['one', 'two']) {
    console.log(`\nAfter change ${name} of ${changed}:`)
    await app.measure(async () => app.change(copy, changed, `\n// Change ${name}\n`))
  }
  await app.stop()
}

await (args.includes(COMPARE) ? compare() : measureAll())
// Agents that were asked for their version can still run.
process.exit()
