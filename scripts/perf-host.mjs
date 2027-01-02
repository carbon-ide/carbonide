// Starts the background process of the app without a window, and measures how long it takes to give a map.
import { appendFileSync, mkdtempSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { serialize } from 'node:v8'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'out', 'perf')
const entries = {
  runtime: 'src/host/runtime.ts',
  client: 'src/host/map-client.ts',
  store: 'src/host/map-store.ts',
  discover: 'src/host/graph/discover.ts',
  graph: 'src/shared/graph.ts',
  watch: 'src/host/watch.ts',
  'map-thread': 'src/host/map-thread.ts'
}
/** How long nothing may happen before the work after a map counts as done. A save starts after a second. */
const QUIET_MS = 1500
/** Above this share of one processor, something still runs in the background. The timers here need a few percent. */
const BUSY = 0.25

export async function buildHost() {
  // Only here, so that a process that only measures does not have Vite in its memory.
  const { build } = await import('vite')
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
}

/** A module that `buildHost` made. */
export const builtModule = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href)

export const megabytes = () => Math.round(process.memoryUsage.rss() / 1024 / 1024)
export const wait = (ms) => new Promise((done) => setTimeout(done, ms))

/** The middle value, so one slow moment of the computer does not count. */
export const middle = (values) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]

/** Gives what starts the background process, with its thread like in the app, or without it. */
export async function loadHost(temp) {
  const [{ createHostRuntime }, { createMapThread }, { createMapStore }, { watchProject }] = await Promise.all(
    ['runtime', 'client', 'store', 'watch'].map(builtModule)
  )

  /**
   * `isWatching` uses the watcher of the app, so a change also takes the time until it is noticed. Without it, `change` says
   * itself what changed.
   */
  return function start({ hasThread = true, write = console.log, folder = mkdtempSync(join(temp, 'maps-')), isWatching = false } = {}) {
    let maps = 0
    /** The time of the newest line, map, or saved map. */
    let lastAt = performance.now()
    /** When each step of the newest load ended. */
    let marks = []
    /** When the watcher of a project that opens was ready. The load of the map waits for it. */
    let watcherAt = null
    const watch = (...args) => {
      const watcher = watchProject(...args)
      const noteReady = () => {
        watcherAt = performance.now()
      }
      watcher.ready.then(noteReady, () => undefined)
      return watcher
    }
    const note = () => {
      lastAt = performance.now()
    }
    const fail = (reason) => {
      console.error(reason)
      process.exit(1)
    }
    const onUnsaved = (_root, reason) => fail(`The map could not be saved: ${reason}`)
    const saved = { folder, version: 'perf' }
    /** Notes the steps, because after a change the app does not write them. */
    const withMarks = (work) => ({
      ...work,
      load(path, options) {
        marks = [...(watcherAt === null ? [] : [['starting the watcher', watcherAt]]), ['before the load', performance.now()]]
        watcherAt = null
        const report = (step, done, total) => {
          if (done >= total) {
            marks.push([step, performance.now()])
          }
          options.report(step, done, total)
        }
        return work.load(path, { ...options, report })
      }
    })
    const host = createHostRuntime({
      ...(hasThread
        ? { mapWork: withMarks(createMapThread({ path: join(outDir, 'map-thread.mjs'), maps: saved, onUnsaved, onFailure: fail })) }
        : { maps: createMapStore({ ...saved, onError: onUnsaved }) }),
      watch: isWatching ? watch : () => ({ ready: Promise.resolve(), failed: () => false, close: async () => undefined }),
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
        } else if (message.type === 'project.rejected') {
          fail(message.error)
        }
      }
    })
    /** Each save gives a new file. */
    const savedMaps = () =>
      readdirSync(folder).map((name) => `${name} ${statSync(join(folder, name), { throwIfNoEntry: false })?.ino}`).join()
    const isSaving = () => readdirSync(folder).some((name) => name.endsWith('.tmp'))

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
      const mapAt = performance.now()
      const took = mapAt - startedAt
      const steps = marks.map(([name, at], index) => [name, at - (marks[index - 1]?.[1] ?? startedAt)])
      if (marks.length > 0) {
        const isSavedMap = !marks.some(([name]) => name === 'finish')
        steps.push([isSavedMap ? 'loading the saved map' : 'handing it over', mapAt - marks.at(-1)[1]])
      }
      let seen = savedMaps()
      let savedAt = null
      let cpu = process.cpuUsage()
      let cpuAt = performance.now()
      while (performance.now() - lastAt < quietMs) {
        await wait(20)
        if (savedMaps() !== seen) {
          seen = savedMaps()
          savedAt = performance.now()
          note()
        }
        if (isSaving()) {
          note()
        }
        if (performance.now() - cpuAt > 250) {
          // The thread counts too. It reads the parts of the pages after the map is shown.
          const { user, system } = process.cpuUsage(cpu)
          if ((user + system) / 1000 > BUSY * (performance.now() - cpuAt)) {
            note()
          }
          cpu = process.cpuUsage()
          cpuAt = performance.now()
        }
      }
      beat()
      clearInterval(timer)
      clearInterval(memoryTimer)
      const memory = megabytes()
      peak = Math.max(peak, memory)
      write(`Map after ${took.toFixed(0)} ms. Longest time without an answer: ${longest.toFixed(0)} ms`)
      write(`Memory: ${memory} MB afterwards, ${peak} MB at most`)
      return { took, longest, steps, memory, peak, savedAfter: savedAt === null ? null : savedAt - mapAt }
    }

    return {
      measure,
      open: (from) => host.handleRequest({ id: 'open', type: 'project.open', path: from }),
      close: () => host.handleRequest({ id: 'close', type: 'project.close' }),
      change: (folderPath, file, text) => {
        appendFileSync(join(folderPath, file), text)
        if (!isWatching) {
          host.notifyChanged(folderPath, [file])
        }
      },
      stop: () => host.stop()
    }
  }
}
