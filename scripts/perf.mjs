#!/usr/bin/env node
// Reads a project like the app does, without a window, and prints how long each step takes. It only reads the files of
// the project. Its map is saved in a temporary folder, to see how long the second open takes.
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const [path, ...rest] = process.argv.slice(2)
if (!path || rest.length > 0 || !existsSync(path)) {
  console.error('Usage: npm run perf -- <folder of a Next.js project>')
  process.exit(1)
}

const outDir = join(root, 'out', 'perf')
await build({
  configFile: false,
  root,
  logLevel: 'warn',
  build: {
    ssr: true,
    outDir,
    minify: false,
    rollupOptions: {
      input: {
        load: join(root, 'src/host/compilers/next/load.ts'),
        log: join(root, 'src/host/load-log.ts'),
        store: join(root, 'src/host/map-store.ts')
      },
      output: { format: 'es', entryFileNames: '[name].mjs', chunkFileNames: '[name].mjs' }
    }
  }
})
const [{ loadProject }, { createLoadLog }, { createMapStore }] = await Promise.all(
  ['load.mjs', 'log.mjs', 'store.mjs'].map((name) => import(pathToFileURL(join(outDir, name)).href))
)

const project = resolve(path)

async function read(isReload, reuse) {
  const log = createLoadLog((line) => console.log(line), { name: basename(project), isReload })
  const loaded = await loadProject(project, log.report, reuse)
  if (!loaded.ok) {
    log.end({ error: loaded.error })
    process.exit(1)
  }
  log.end({ nodes: loaded.graph.nodes.length, edges: loaded.graph.edges.length, changed: loaded.changed })
  return loaded
}

const folder = mkdtempSync(join(tmpdir(), 'carbonide-perf-'))
// This also runs after process.exit, which a finally does not.
process.on('exit', () => rmSync(folder, { recursive: true, force: true }))

const { graph, unreadable, files } = await read(false)
const store = createMapStore({
  folder,
  version: 'perf',
  delayMs: 0,
  onError: (_root, reason) => {
    console.error(`The map could not be saved: ${reason}`)
    process.exitCode = 1
  }
})
const start = performance.now()
store.save(project, { graph, unreadable, files })
const isSaved = () => readdirSync(folder).some((name) => name.endsWith('.db'))
while (!isSaved() && process.exitCode !== 1) {
  await new Promise((done) => setTimeout(done, 10))
}
if (isSaved()) {
  const took = ((performance.now() - start) / 1000).toFixed(1)
  const size = readdirSync(folder).reduce((sum, name) => sum + statSync(join(folder, name)).size, 0)
  console.log(`Saved the map in ${took} s, ${(size / 1024 / 1024).toFixed(1)} MB`)
  console.log('The second open:')
  await read(false, (now) => {
    const saved = store.read(project)
    const changed = saved && [...now].filter(([file, print]) => saved.files.get(file) !== print).length
    return saved && { ok: true, graph: saved.graph, unreadable: saved.unreadable, changed }
  })
}
console.log('A full read after a change of a file, once the code of Carbonide is warm:')
await read(true)
