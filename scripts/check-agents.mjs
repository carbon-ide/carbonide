// Starts the built app without the packages of the vendors in reach, adds each agent from its real source, and checks
// that its SDK loads and its program starts. It downloads several hundred MB. Nobody is signed in, and no chat runs.
// Run `npm run build` first. Name agents to check only those: `npm run check:agents -- cursor`.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const named = process.argv.slice(2)
const wanted = named.length > 0 ? named : ['claude', 'codex', 'cursor']
const VENDORS = ['@anthropic-ai', '@cursor', '@openai']
const START_MS = 60_000

if (!existsSync(join(root, 'out/main/index.js'))) {
  console.error('Run `npm run build` first.')
  process.exit(1)
}

const work = mkdtempSync(join(tmpdir(), 'carbonide-check-agents-'))
const app = join(work, 'app')
const home = join(work, 'home')
mkdirSync(join(app, 'node_modules'), { recursive: true })
mkdirSync(home)
for (const name of ['out', 'resources', 'package.json']) {
  cpSync(join(root, name), join(app, name), { recursive: true })
}
for (const name of readdirSync(join(root, 'node_modules'))) {
  if (!name.startsWith('.') && !VENDORS.includes(name)) {
    symlinkSync(join(root, 'node_modules', name), join(app, 'node_modules', name), 'junction')
  }
}

// Neither the programs nor the logins and keys of the person who runs this may help.
const system = process.platform === 'win32' ? `${process.env.SystemRoot}\\System32` : '/usr/bin:/bin:/usr/sbin:/sbin'
const env = { ...process.env, PATH: system, HOME: home, USERPROFILE: home }
for (const name of Object.keys(env)) {
  if (/^path$/i.test(name) && name !== 'PATH') {
    delete env[name]
  }
  if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|CURSOR|ELECTRON|CARBONIDE|XDG_CONFIG|XDG_DATA)/i.test(name)) {
    delete env[name]
  }
}

const electron = createRequire(import.meta.url)('electron')
const data = join(work, 'data')
const noScreen = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
const flags = [`--user-data-dir=${data}`, '--remote-debugging-port=0', ...(noScreen ? ['--ozone-platform=headless'] : [])]
const child = spawn(electron, [...flags, app], {
  cwd: work,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
  // The whole group is ended below.
  detached: process.platform !== 'win32'
})
let log = ''
const debugPort = new Promise((resolve, reject) => {
  const take = (chunk) => {
    log += chunk
    const found = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(log)
    if (found) {
      resolve(Number(found[1]))
    }
  }
  child.stdout.on('data', take)
  child.stderr.on('data', take)
  child.on('error', reject)
  child.on('exit', (code) => reject(new Error(`The app ended with the code ${code}.`)))
  setTimeout(() => reject(new Error('The app did not start in time.')), START_MS).unref()
})

async function openPage(port) {
  for (const end = Date.now() + START_MS; Date.now() < end; ) {
    const pages = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json(), () => [])
    const page = pages.find(({ type, url }) => type === 'page' && url.endsWith('index.html'))
    if (page) {
      return page.webSocketDebuggerUrl
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('The window did not open in time.')
}

/** Runs code in the page of the app, so the check goes the same way as a click. */
async function connect(address) {
  const socket = new WebSocket(address)
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = () => reject(new Error('The window could not be reached.'))
  })
  const waiting = new Map()
  let last = 0
  socket.onmessage = ({ data: text }) => {
    const { id, result } = JSON.parse(text)
    waiting.get(id)?.(result)
    waiting.delete(id)
  }
  return (expression) =>
    new Promise((resolve, reject) => {
      const id = ++last
      waiting.set(id, ({ result, exceptionDetails }) =>
        exceptionDetails
          ? reject(new Error(exceptionDetails.exception?.description ?? exceptionDetails.text))
          : resolve(result.value)
      )
      socket.send(
        JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })
      )
    })
}

const problems = []
try {
  const run = await connect(await openPage(await debugPort))
  const states = async () => Object.fromEntries((await run('carbonide.agents.list()')).map((state) => [state.provider, state]))
  const adapters = async () => Object.fromEntries((await run('carbonide.chat.options()')).map((adapter) => [adapter.provider, adapter]))
  const before = await states()
  for (const agent of wanted) {
    const check = async () => {
      if (before[agent]?.state !== 'missing') {
        throw new Error(`it is in reach before it was added: ${JSON.stringify(before[agent])}`)
      }
      const offered = await run(`carbonide.agents.offer(${JSON.stringify(agent)})`)
      if (!offered.ok) {
        throw new Error(offered.error)
      }
      const { bytes, from, packages } = offered.offer
      if (bytes === null) {
        throw new Error(`${from} did not say how large the download is, so the user cannot know it before`)
      }
      const started = Date.now()
      const added = await run(`carbonide.agents.add(${JSON.stringify(agent)}, false)`)
      if (!added.ok) {
        throw new Error(added.error)
      }
      const state = (await states())[agent]
      const asked = Date.now()
      const adapter = (await adapters())[agent]
      const answerMs = Date.now() - asked
      // Each of them answers only through its loaded SDK or its running program, also without a login.
      if (state.state !== 'ready' || !adapter?.available || adapter.login?.state === 'unavailable') {
        // A second answer tells a program that starts slowly from one that does not work. Both fail the check.
        const askedAgain = Date.now()
        const { available, login } = (await adapters())[agent] ?? {}
        const second = { available, login, answerMs: Date.now() - askedAgain }
        throw new Error(`it does not work after it was added: ${JSON.stringify({ answerMs, second, state, adapter })}`)
      }
      const seconds = Math.round((Date.now() - started) / 1000)
      console.log(`ok   ${agent}: ${packages.join(', ')} from ${from}, ${bytes} bytes, ${seconds} s, answered in ${answerMs} ms, login ${adapter.login?.state}`)
    }
    await check().catch((error) => {
      problems.push(agent)
      console.error(`FAIL ${agent}: ${error.message}`)
    })
  }
} catch (error) {
  problems.push('app')
  console.error(`FAIL ${error.message}\n${log.slice(-2000)}`)
} finally {
  if (child.exitCode === null && child.pid !== undefined) {
    const ended = new Promise((resolve) => child.once('exit', resolve))
    child.kill()
    await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 10_000))])
    try {
      if (process.platform !== 'win32') {
        process.kill(-child.pid, 'SIGKILL')
      }
    } catch {
      // Everything ended by itself.
    }
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
console.log(`Carbonide ${version} on ${process.platform} ${process.arch}. Signing in and a real chat were not tried.`)
process.exit(problems.length > 0 ? 1 : 0)
