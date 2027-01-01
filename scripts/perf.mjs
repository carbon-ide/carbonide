#!/usr/bin/env node
// Reads a project like the app does, without a window, and prints how long each step takes. It only reads the files.
import { existsSync } from 'node:fs'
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
      input: { load: join(root, 'src/host/compilers/next/load.ts'), log: join(root, 'src/host/load-log.ts') },
      output: { format: 'es', entryFileNames: '[name].mjs', chunkFileNames: '[name].mjs' }
    }
  }
})
const [{ loadProject }, { createLoadLog }] = await Promise.all(
  ['load.mjs', 'log.mjs'].map((name) => import(pathToFileURL(join(outDir, name)).href))
)

const project = resolve(path)
// The second one is what a change of a file costs, once the code of Carbonide is warm.
for (const isReload of [false, true]) {
  const log = createLoadLog((line) => console.log(line), { name: basename(project), isReload })
  const loaded = await loadProject(project, log.report)
  if (!loaded.ok) {
    log.end({ error: loaded.error })
    process.exit(1)
  }
  log.end({ nodes: loaded.graph.nodes.length, edges: loaded.graph.edges.length })
}
