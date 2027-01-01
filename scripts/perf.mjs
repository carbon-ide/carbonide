#!/usr/bin/env node
// Reads a project like the app does, without a window, and prints how long each step takes, also after a change of one
// file. It only reads the files of the project. What it saves and changes is a copy in a temporary folder.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const MADE_UP = '--made-up'
const [path, changedFile, ...rest] = process.argv.slice(2)
if (!path || rest.length > 0 || (path !== MADE_UP && !existsSync(path))) {
  console.error(`Usage: npm run perf -- <folder of a Next.js project, or ${MADE_UP}> [file to change]`)
  process.exit(1)
}

const outDir = join(root, 'out', 'perf')
const entries = {
  load: 'src/host/compilers/next/load.ts',
  log: 'src/host/load-log.ts',
  store: 'src/host/map-store.ts',
  memory: 'src/host/compilers/memory.ts',
  fixtures: 'src/host/compilers/next/large.fixtures.ts'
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
const [
  { loadProject },
  { createLoadLog },
  { createMapStore },
  { createLoadMemory },
  { largeProject, largeProjectWithParts }
] = await Promise.all(Object.keys(entries).map((name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href)))

const temp = mkdtempSync(join(tmpdir(), 'carbonide-perf-'))
// This also runs after process.exit, which a finally does not.
process.on('exit', () => rmSync(temp, { recursive: true, force: true }))
const folder = join(temp, 'maps')
mkdirSync(folder)

const project = path === MADE_UP ? makeProject(join(temp, 'made-up')) : resolve(path)
const memory = createLoadMemory()

/** About 1,600 code files. The ones that are no page get more functions, so that they are as long as real ones. */
function makeProject(target) {
  const files = [
    ['package.json', '{ "dependencies": { "next": "16.0.0" } }'],
    ['tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }'],
    ...largeProject(500),
    ...largeProjectWithParts(220)
  ]
  for (const [file, text] of files) {
    const isPage = file.endsWith('page.tsx') || file.endsWith('.json')
    const more = isPage ? [] : Array.from({ length: 12 }, (_, index) => helper(`${file.replace(/\W/g, '_')}_${index}`))
    mkdirSync(dirname(join(target, file)), { recursive: true })
    writeFileSync(join(target, file), [text, ...more].join('\n'))
  }
  return target
}

function helper(name) {
  return `
/** Adds the total to each row of ${name}. */
export function with_${name}(input, options = {}) {
  const rows = (input ?? []).filter((row) => row.id !== null).map((row) => ({ ...row, label: \`\${row.name} x\`, total: row.a + row.b }))
  if (options.isSorted) { rows.sort((left, right) => left.total - right.total) }
  return rows.length > 0 ? rows : null
}`
}

async function read(from, { isReload = false, reuse } = {}) {
  const log = createLoadLog((line) => console.log(line), { name: basename(from), isReload })
  // How long the app could not answer.
  let last = performance.now()
  let longest = 0
  const beat = () => {
    longest = Math.max(longest, performance.now() - last)
    last = performance.now()
  }
  const timer = setInterval(beat, 5)
  const loaded = await loadProject(from, log.report, reuse, { memory })
  beat()
  clearInterval(timer)
  if (!loaded.ok) {
    log.end({ error: loaded.error })
    process.exit(1)
  }
  const { graph, changed, parsed } = loaded
  log.end({ nodes: graph.nodes.length, edges: graph.edges.length, changed, parsed })
  console.log(`Longest time without an answer: ${(longest / 1000).toFixed(2)} s`)
  return loaded
}

const store = createMapStore({
  folder,
  version: 'perf',
  delayMs: 0,
  onError: (_root, reason) => {
    console.error(`The map could not be saved: ${reason}`)
    process.exitCode = 1
  }
})
const databases = () => readdirSync(folder).filter((name) => name.endsWith('.db')).map((name) => statSync(join(folder, name)))

async function save(from, { graph, unreadable, files, remembered }) {
  const before = new Set(databases().map(({ ino }) => ino))
  const start = performance.now()
  store.save(from, { graph, unreadable, files, remembered })
  // Each save gives a new file.
  for (let saved; process.exitCode !== 1; ) {
    saved = databases().find(({ ino }) => !before.has(ino))
    const took = (performance.now() - start) / 1000
    if (saved) {
      console.log(`Saved the map in ${took.toFixed(1)} s, ${(saved.size / 1024 / 1024).toFixed(1)} MB`)
      return
    }
    if (took > 30) {
      console.error('The map was not saved within 30 s.')
      process.exitCode = 1
    }
    await new Promise((done) => setTimeout(done, 10))
  }
}

const first = await read(project)
await save(project, first)
if (databases().length > 0) {
  console.log('\nThe second open:')
  await read(project, {
    reuse: (now) => {
      const saved = store.read(project)
      const changed = saved && [...now].filter(([file, print]) => saved.files.get(file) !== print).length
      return saved && { ok: true, graph: saved.graph, unreadable: saved.unreadable, changed }
    }
  })
}

const copy = join(temp, basename(project) === 'made-up' ? 'changed' : basename(project))
for (const file of new Set([...first.files.keys(), 'package.json'])) {
  if (existsSync(join(project, file)) && statSync(join(project, file)).isFile()) {
    mkdirSync(dirname(join(copy, file)), { recursive: true })
    copyFileSync(join(project, file), join(copy, file))
  }
}
const isPage = (file) => /(^|\/)page\.[jt]sx?$/.test(file)
const changed = changedFile ?? [...first.files.keys()].find(isPage) ?? [...first.files.keys()][0]
// The first one also warms up the code of Carbonide.
for (const note of ['one', 'two']) {
  appendFileSync(join(copy, changed), `\n// Change ${note}\n`)
  console.log(`\nAfter change ${note} of ${changed}:`)
  await save(copy, await read(copy))
}
