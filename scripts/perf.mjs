#!/usr/bin/env node
// Opens a project in the background process of the app, without a window, and prints how long each step takes, also after
// a change of one file, and how long that process could not answer. It only reads the files of the project. What it saves
// and changes is a copy in a temporary folder.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { serialize } from 'node:v8'
import { build } from 'vite'
import { makeLargeProject } from './large-project.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const MADE_UP = '--made-up'
/** Measures what the thread changes: each open is done with and without it, one after the other. */
const COMPARE = '--compare'
/** How long nothing may happen before the work after a map counts as done. A save starts after a second. */
const QUIET_MS = 1500
const args = process.argv.slice(2)
const [path, changedFile, ...rest] = args.filter((arg) => arg !== COMPARE)
if (!path || rest.length > 0 || (path !== MADE_UP && !existsSync(path))) {
  console.error(`Usage: npm run perf -- <folder of a Next.js project, or ${MADE_UP}> [file to change] [${COMPARE}]`)
  process.exit(1)
}

const outDir = join(root, 'out', 'perf')
const entries = {
  runtime: 'src/host/runtime.ts',
  client: 'src/host/map-client.ts',
  store: 'src/host/map-store.ts',
  discover: 'src/host/graph/discover.ts',
  'map-thread': 'src/host/map-thread.ts'
}
await build({
  configFile: false,
  root,
  logLevel: 'warn',
  build: {
    ssr: true,
    outDir,
    minify: false,
    rollupOptions: {
      input: Object.fromEntries(Object.entries(entries).map(([name, file]) => [name, join(root, file)])),
      output: { format: 'es', entryFileNames: '[name].mjs', chunkFileNames: '[name].mjs' }
    }
  }
})
const [{ createHostRuntime }, { createMapThread }, { createMapStore }, { inventory }] = await Promise.all(
  ['runtime', 'client', 'store', 'discover'].map((name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href))
)

const temp = mkdtempSync(join(tmpdir(), 'carbonide-perf-'))
// This also runs after process.exit, which a finally does not.
process.on('exit', () => rmSync(temp, { recursive: true, force: true }))

const megabytes = () => Math.round(process.memoryUsage.rss() / 1024 / 1024)
const wait = (ms) => new Promise((done) => setTimeout(done, ms))

/** The background process, with its thread like in the app, or without it. */
function start({ hasThread = true, write = console.log } = {}) {
  const folder = mkdtempSync(join(temp, 'maps-'))
  let maps = 0
  /** The time of the newest line, map, or saved map. */
  let lastAt = performance.now()
  const note = () => {
    lastAt = performance.now()
  }
  const fail = (reason) => {
    console.error(reason)
    process.exit(1)
  }
  const onUnsaved = (_root, reason) => fail(`The map could not be saved: ${reason}`)
  const saved = { folder, version: 'perf' }
  const host = createHostRuntime({
    ...(hasThread
      ? { mapWork: createMapThread({ path: join(outDir, 'map-thread.mjs'), maps: saved, onUnsaved, onFailure: fail }) }
      : { maps: createMapStore({ ...saved, onError: onUnsaved }) }),
    // The script says itself what changed.
    watch: () => ({ ready: Promise.resolve(), failed: () => false, close: async () => undefined }),
    log: (line) => {
      write(line)
      note()
    }
  })
  host.attachPort({
    on: () => undefined,
    start: () => undefined,
    postMessage: (message) => {
      // In the app, this process writes each message for the window, and another one reads it.
      serialize(message)
      if (message.event?.type === 'graph.updated') {
        maps += 1
        note()
      } else if (message.event?.type === 'graph.failed') {
        fail(message.event.payload.error)
      }
    }
  })
  /** Each save gives a new file. */
  const savedMaps = () =>
    readdirSync(folder).map((name) => `${name} ${statSync(join(folder, name), { throwIfNoEntry: false })?.ino}`).join()

  /** Starts something that gives a new map, and measures until the map and the work after it are done. */
  async function measure(begin, quietMs = QUIET_MS) {
    const startedAt = performance.now()
    let last = startedAt
    let longest = 0
    let peak = 0
    const beat = () => {
      longest = Math.max(longest, performance.now() - last)
      last = performance.now()
    }
    const timer = setInterval(beat, 5)
    // Less often, because each look also holds up the thread.
    const memoryTimer = setInterval(() => {
      peak = Math.max(peak, megabytes())
    }, 100)
    const before = maps
    await begin()
    while (maps === before) {
      await wait(1)
    }
    const took = performance.now() - startedAt
    let seen = savedMaps()
    while (performance.now() - lastAt < quietMs) {
      await wait(20)
      if (savedMaps() !== seen) {
        seen = savedMaps()
        note()
      }
    }
    beat()
    clearInterval(timer)
    clearInterval(memoryTimer)
    write(`Map after ${took.toFixed(0)} ms. Longest time without an answer: ${longest.toFixed(0)} ms`)
    write(`Memory: ${megabytes()} MB afterwards, ${Math.max(peak, megabytes())} MB at most`)
    return { took, longest }
  }

  return {
    measure,
    open: (from) => host.handleRequest({ id: 'open', type: 'project.open', path: from }),
    close: () => host.handleRequest({ id: 'close', type: 'project.close' }),
    change: (folderPath, file, text) => {
      appendFileSync(join(folderPath, file), text)
      host.notifyChanged(folderPath, [file])
    },
    stop: () => host.stop()
  }
}

const project = path === MADE_UP ? await makeLargeProject(join(temp, 'made-up')) : resolve(path)

/** The middle value, so one slow moment of the computer does not count. */
const middle = (values) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)].toFixed(0)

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
      `${name}: ${middle(took)} ms, longest time without an answer ${Math.max(...longest).toFixed(0)} ms (${took.map((ms) => ms.toFixed(0)).join(', ')})`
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
