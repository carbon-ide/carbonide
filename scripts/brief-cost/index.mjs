#!/usr/bin/env node
// Measures the tokens of a first fill of briefs with real agents. This uses the plans that are signed in on this computer
// and can cost real money. See docs/brief-cost.md.
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'vite'
import { AGENTS } from './agents.mjs'
import { measure, readResults } from './measure.mjs'
import { renderReport } from './report.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const USAGE = `Usage: npm run brief-cost -- [options] small=<folder> [medium=<folder>]

Each folder is a Next.js project in git, without changes. Codex and Cursor fill only the first one.
  --count             Only count the files and briefs, without an agent
  --agents <names>    ${AGENTS.join(',')} by default
  --runs <number>     Complete runs for each project and agent, 2 by default
  --budget <dollars>  No new run starts once the Claude runs cost this much, 60 by default
  --model <id>        Instead of the model that the agent is set up with. Use it with one agent
  --mode <name>       The permission mode: supervised by default, as in the app, or accept-edits
  --source <name=url> Where a project is from, for the report
  --out <file>        The results, docs/brief-cost.json by default. Runs in it are not done again`

function fail(text) {
  console.error(text)
  process.exit(1)
}

let parsed
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      count: { type: 'boolean', default: false },
      agents: { type: 'string', default: AGENTS.join(',') },
      runs: { type: 'string', default: '2' },
      budget: { type: 'string', default: '60' },
      model: { type: 'string' },
      mode: { type: 'string', default: 'supervised' },
      source: { type: 'string', multiple: true, default: [] },
      out: { type: 'string', default: join(root, 'docs/brief-cost.json') }
    }
  })
} catch (error) {
  fail(`${error.message}\n\n${USAGE}`)
}
const { values, positionals } = parsed
const pair = (text) => [text.slice(0, text.indexOf('=')), text.slice(text.indexOf('=') + 1)]
const sources = new Map(values.source.map(pair))
const projects = positionals.map(pair).map(([name, folder]) => ({ name, folder: resolve(folder), source: sources.get(name) }))
const agents = values.agents.split(',')
const [runs, budgetUsd] = [Number(values.runs), Number(values.budget)]
if (
  projects.length === 0 ||
  projects.some(({ name, folder }) => !/^[\w-]+$/.test(name) || !existsSync(folder)) ||
  agents.some((agent) => !AGENTS.includes(agent)) ||
  (values.model && agents.length > 1) ||
  !['supervised', 'accept-edits'].includes(values.mode) ||
  !Number.isInteger(runs) ||
  !(budgetUsd >= 0)
) {
  fail(USAGE)
}

const outDir = join(root, 'out', 'brief-cost')
await build({
  configFile: false,
  root,
  logLevel: 'warn',
  build: {
    ssr: true,
    outDir,
    minify: false,
    rollupOptions: { input: { app: join(root, 'scripts/brief-cost/app.ts') }, output: { format: 'es', entryFileNames: '[name].mjs' } }
  }
})
const app = await import(pathToFileURL(join(outDir, 'app.mjs')).href)

const file = resolve(values.out)
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    process.exitCode = code
    console.log('\nStopping the agent. Press Ctrl+C again to end at once, which can leave it behind.')
  })
}
const stopped = await measure(app, {
  projects,
  agents,
  runs,
  budgetUsd,
  model: values.model,
  permissionMode: values.mode,
  file,
  countOnly: values.count,
  log: console.log
})
console.log(`\n${renderReport(readResults(file))}`)
if (stopped) {
  console.log(`\nStopped early. ${stopped}`)
}
// Agents that were asked for their version can still run.
process.exit()
