import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, createReadStream, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { createGunzip } from 'node:zlib'
import { findClaudeOnPath } from '../host/adapters/claude-binary'
import { resolveVendorCommand, runVendorCommand } from '../host/adapters/login'
import {
  AGENT_PACKAGES,
  installedAgent,
  packageDir,
  packageId,
  platformPackage,
  recordPath,
  type AgentPackage,
  type AgentPackageList,
  type AgentRecord
} from '../host/agent-folder'
import { VENDOR_PROVIDERS, type VendorProvider } from '../shared/adapters'
import { AGENT_NAMES, type AgentOfferResult, type AgentResult, type AgentState, type AgentWork } from '../shared/agents'
import { ArchiveError, untar } from './untar'

const REGISTRY = 'https://registry.npmjs.org'
/** A site that sends nothing for this long is not going to. */
const STALL_MS = 60_000
const SIZE_TIMEOUT_MS = 15_000
const VERSION_TIMEOUT_MS = 10_000

export const AGENT_TERMS: Record<VendorProvider, string> = {
  claude: 'https://code.claude.com/docs/en/legal-and-compliance',
  codex: 'https://openai.com/policies/terms-of-use/',
  cursor: 'https://cursor.com/terms-of-service'
}

/** The package that `npm install` adds when Carbonide runs from the code. */
const CODE_PACKAGES: Partial<Record<VendorProvider, string>> = {
  claude: '@anthropic-ai/claude-agent-sdk',
  cursor: '@cursor/sdk'
}

/** Its text is for the user. */
class AddError extends Error {}

export type Agents = {
  list: () => AgentState[]
  offer: (provider: VendorProvider) => Promise<AgentOfferResult>
  add: (provider: VendorProvider, useOwn: boolean) => Promise<AgentResult>
  cancel: (provider: VendorProvider) => Promise<void>
  remove: (provider: VendorProvider) => Promise<AgentResult>
  /** Cancels every download. Resolves when their files are gone. */
  stop: () => Promise<void>
}

export type AgentsOptions = {
  /** In the data folder of the app, so it survives an update of Carbonide. */
  dir: string
  onUpdate: (states: AgentState[]) => void
  fetch?: typeof fetch
  registry?: string
  packages?: AgentPackageList
  isInCode?: (provider: VendorProvider) => boolean
  findProgram?: (provider: VendorProvider) => { path: string; onPath: boolean } | null
  /** Whether the program of the user starts. */
  startsProgram?: (path: string) => Promise<boolean>
  stallMs?: number
}

function isInCode(provider: VendorProvider): boolean {
  const name = CODE_PACKAGES[provider]
  try {
    return name !== undefined && createRequire(import.meta.url).resolve(name) !== ''
  } catch {
    return false
  }
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Finds the `claude` or `codex` of the user. An app that a desktop starts does not get the `PATH` of the shell. */
export function findOwnProgram(
  provider: VendorProvider,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): { path: string; onPath: boolean } | null {
  if (provider === 'cursor') {
    return null
  }
  const find = (PATH: string): string | null => {
    if (provider === 'claude') {
      return findClaudeOnPath({ ...env, PATH, Path: undefined })
    }
    if (process.platform === 'win32') {
      const found = resolveVendorCommand('codex', { ...env, PATH, Path: undefined })
      return found === 'codex' ? null : found
    }
    return PATH.split(delimiter).filter(isAbsolute).map((folder) => join(folder, 'codex')).find(isProgram) ?? null
  }
  const onPath = find(env.PATH ?? env.Path ?? '')
  if (onPath) {
    return { path: onPath, onPath: true }
  }
  const usual = [join(home, '.local', 'bin'), ...(process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin'])]
  const path = find(usual.join(delimiter))
  return path ? { path, onPath: false } : null
}

async function startsOwnProgram(path: string): Promise<boolean> {
  const { code } = await runVendorCommand(path, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS, env: process.env })
  return code === 0
}

function errorCode(error: unknown): string | undefined {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: unknown }
  return typeof code === 'string' ? code : cause ? errorCode(cause) : undefined
}

function problemText(error: unknown, host: string): string {
  if (error instanceof AddError) {
    return error.message
  }
  if (error instanceof ArchiveError) {
    return `A downloaded file could not be unpacked, so nothing was added. ${error.message}`
  }
  const code = errorCode(error)
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return 'The disk is full. Free some space, then try again.'
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return 'Carbonide is not allowed to write in its data folder. Check its permissions, then try again.'
  }
  // `fetch` reports every failed connection as a TypeError.
  if (error instanceof TypeError) {
    return `${host} could not be reached. Check the internet connection, and whether a firewall or proxy blocks that site.`
  }
  return `The files could not be added. ${error instanceof Error ? error.message : ''}`.trim()
}

/** Adds the agents that the user asks for. The packages and their site are fixed, so nobody else can name one. */
export function createAgents(options: AgentsOptions): Agents {
  const { dir, onUpdate } = options
  const load = options.fetch ?? fetch
  const registry = options.registry ?? REGISTRY
  const packages = options.packages ?? AGENT_PACKAGES
  const inCode = options.isInCode ?? isInCode
  const findProgram = options.findProgram ?? findOwnProgram
  const startsProgram = options.startsProgram ?? startsOwnProgram
  const stallMs = options.stallMs ?? STALL_MS
  const { host } = new URL(registry)
  const running = new Map<VendorProvider, { controller: AbortController; done: Promise<unknown>; work: AgentWork }>()
  const errors = new Map<VendorProvider, string>()
  const sizes = new Map<string, number>()

  /** Only the folders that a finished agent names are kept. The others are from a download or an agent that is gone. */
  function removeLeftovers(): void {
    try {
      const kept = VENDOR_PROVIDERS.map((provider) => installedAgent(provider, dir, packages)?.folder)
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^(claude|codex|cursor)-[\w-]+$/.test(entry.name) && !kept.includes(entry.name)) {
          rmSync(join(dir, entry.name), { recursive: true, force: true })
        }
      }
    } catch {
      // The folder is not there yet, or Windows still uses a file. The next start tries again.
    }
  }
  removeLeftovers()

  function stateOf(provider: VendorProvider): AgentState {
    const installed = installedAgent(provider, dir, packages)
    const offered = platformPackage(packages[provider]) ? packages[provider].version : null
    const base = {
      provider,
      offered,
      program: installed?.program ?? null,
      work: running.get(provider)?.work ?? null,
      error: errors.get(provider) ?? null
    }
    if (installed?.state === 'ready') {
      return { ...base, state: 'ready', source: 'added', version: installed.version }
    }
    if (inCode(provider)) {
      return { ...base, state: 'ready', source: 'code', version: null, program: null }
    }
    if (installed) {
      return { ...base, state: installed.state, source: 'added', version: installed.version }
    }
    // Codex needs nothing but its program.
    const own = provider === 'codex' ? findProgram(provider) : null
    return own?.onPath
      ? { ...base, state: 'ready', source: 'own', version: null, program: own.path }
      : { ...base, state: 'missing', source: null, version: null }
  }

  const list = (): AgentState[] => VENDOR_PROVIDERS.map(stateOf)
  const publish = (): void => onUpdate(list())

  function wantedPackages(provider: VendorProvider, useOwn: boolean): AgentPackage[] {
    const own = platformPackage(packages[provider])
    if (!own && !(useOwn && provider !== 'cursor')) {
      throw new AddError(`Carbonide cannot add ${AGENT_NAMES[provider]} on this system (${process.platform} ${process.arch}).`)
    }
    return [...packages[provider].common, ...(own && !useOwn ? [own] : [])]
  }

  function addressOf({ name, version }: AgentPackage): string {
    return `${registry}/${name}/-/${name.split('/').at(-1)}-${version}.tgz`
  }

  async function request(entry: AgentPackage, signal: AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
    const response = await load(addressOf(entry), { signal, headers, redirect: 'error', credentials: 'omit' })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new AddError(
        response.status === 404
          ? `${host} no longer has ${packageId(entry)}. A newer Carbonide may have another version.`
          : `${host} refused the download with the status ${response.status}. A firewall or proxy can cause this too.`
      )
    }
    // A part of the file comes with the size of all of it, such as `bytes 0-0/1234`.
    const whole = response.status === 206 ? response.headers.get('content-range')?.split('/')[1] : response.headers.get('content-length')
    const size = Number(whole ?? NaN)
    if (Number.isInteger(size) && size > 0) {
      sizes.set(entry.integrity, size)
    }
    return response
  }

  /** The registry names no size in its answer to HEAD, so this asks for the first byte, and reads nothing of it. */
  async function askSize(entry: AgentPackage, signal: AbortSignal): Promise<void> {
    const response = await request(entry, signal, { range: 'bytes=0-0' })
    await response.body?.cancel().catch(() => undefined)
  }

  function totalSize(entries: AgentPackage[]): number | null {
    const known = entries.map(({ integrity }) => sizes.get(integrity))
    return known.every((size) => size !== undefined) ? known.reduce((sum, size) => sum + size, 0) : null
  }

  async function offer(provider: VendorProvider): Promise<AgentOfferResult> {
    try {
      const own = findProgram(provider)
      const withOwn = own ? wantedPackages(provider, true) : []
      const supported = platformPackage(packages[provider]) !== null
      const all = own && !supported ? withOwn : wantedPackages(provider, false)
      const signal = AbortSignal.timeout(SIZE_TIMEOUT_MS)
      await Promise.all(all.filter(({ integrity }) => !sizes.has(integrity)).map((entry) => askSize(entry, signal)))
      return {
        ok: true,
        offer: {
          from: host,
          packages: all.map(packageId),
          bytes: totalSize(all),
          own: own ? { path: own.path, bytes: totalSize(withOwn) } : null,
          terms: AGENT_TERMS[provider]
        }
      }
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError'
      return { ok: false, error: timedOut ? `${host} did not answer in time. Try again.` : problemText(error, host) }
    }
  }

  /** Writes the archive to `path` and checks it. A file with another hash is never unpacked. */
  async function download(entry: AgentPackage, path: string, signal: AbortSignal, onBytes: (count: number) => void): Promise<void> {
    const stalled = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const waitForMore = (): void => {
      clearTimeout(timer)
      timer = setTimeout(
        () => stalled.abort(new AddError(`${host} stopped sending. Check the internet connection, then try again.`)),
        stallMs
      )
    }
    const changed = new AddError(
      `${packageId(entry)} is not the file that Carbonide was tested with, so it was deleted. Something on the way may have changed it.`
    )
    try {
      waitForMore()
      const response = await request(entry, AbortSignal.any([signal, stalled.signal]))
      const hash = createHash('sha512')
      const limit = sizes.get(entry.integrity) ?? Infinity
      let received = 0
      const file = await open(path, 'wx')
      try {
        for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
          waitForMore()
          received += chunk.length
          if (received > limit) {
            throw changed
          }
          hash.update(chunk)
          await file.writeFile(chunk)
          onBytes(chunk.length)
        }
      } finally {
        await file.close()
      }
      if (`sha512-${hash.digest('base64')}` !== entry.integrity) {
        throw changed
      }
    } catch (error) {
      signal.throwIfAborted()
      // The reason of an abort arrives in different forms, so it is taken from the signal.
      throw stalled.signal.aborted ? stalled.signal.reason : error
    } finally {
      clearTimeout(timer)
      // Ends the request also when nothing has read its answer, such as when the file could not be made.
      stalled.abort()
    }
  }

  async function install(provider: VendorProvider, useOwn: boolean, signal: AbortSignal, onWork: (work: AgentWork) => void): Promise<void> {
    const wanted = wantedPackages(provider, useOwn)
    const own = useOwn ? findProgram(provider) : null
    if (useOwn && !own) {
      throw new AddError(`The ${provider} program is not on this computer any more. Try again.`)
    }
    if (own && !(await startsProgram(own.path))) {
      throw new AddError(`${own.path} does not start. Choose the download instead, or repair that program.`)
    }
    signal.throwIfAborted()
    const folder = `${provider}-${randomUUID()}`
    const root = join(dir, folder)
    try {
      await mkdir(root, { recursive: true })
      let received = 0
      for (const [index, entry] of wanted.entries()) {
        const archive = join(root, `${index}.tgz`)
        await download(entry, archive, signal, (count) => {
          received += count
          const total = totalSize(wanted)
          onWork({ step: 'download', percent: total ? Math.min(100, Math.floor((received / total) * 100)) : null })
        })
      }
      onWork({ step: 'unpack', percent: null })
      for (const [index, entry] of wanted.entries()) {
        const archive = join(root, `${index}.tgz`)
        const packed = createReadStream(archive)
        const unpacked = createGunzip()
        packed.on('error', (error) => unpacked.destroy(error))
        try {
          await untar(packed.pipe(unpacked), packageDir(root, entry), { programs: entry.programs, signal })
        } finally {
          packed.destroy()
        }
        await rm(archive, { force: true })
      }
      signal.throwIfAborted()
      const record: AgentRecord = {
        version: packages[provider].version,
        folder,
        packages: wanted.map(packageId),
        program: own?.path ?? null
      }
      // Only this step puts the files to use, and it happens at once or not at all.
      const draft = join(root, 'record.json')
      await writeFile(draft, JSON.stringify(record))
      signal.throwIfAborted()
      await rename(draft, recordPath(dir, provider))
    } catch (error) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
      throw error
    }
    // The files from before stay until the next start, because a chat can still work with them.
  }

  async function add(provider: VendorProvider, useOwn: boolean): Promise<AgentResult> {
    if (running.has(provider)) {
      return { ok: false, error: `${AGENT_NAMES[provider]} is being added already.` }
    }
    const controller = new AbortController()
    const entry = { controller, done: Promise.resolve() as Promise<unknown>, work: { step: 'download', percent: null } as AgentWork }
    running.set(provider, entry)
    errors.delete(provider)
    publish()
    const work = install(provider, useOwn, controller.signal, (next) => {
      if (next.step !== entry.work.step || next.percent !== entry.work.percent) {
        entry.work = next
        publish()
      }
    })
    entry.done = work.catch(() => undefined)
    try {
      await work
      return { ok: true }
    } catch (error) {
      if (controller.signal.aborted) {
        return { ok: false, error: 'The download was canceled.', canceled: true }
      }
      const text = problemText(error, host)
      errors.set(provider, text)
      return { ok: false, error: text }
    } finally {
      running.delete(provider)
      publish()
    }
  }

  async function cancel(provider: VendorProvider): Promise<void> {
    const entry = running.get(provider)
    entry?.controller.abort()
    await entry?.done
  }

  return {
    list,
    offer,
    add,
    cancel,
    remove: async (provider) => {
      if (running.has(provider)) {
        return { ok: false, error: `${AGENT_NAMES[provider]} is being added. Cancel that first.` }
      }
      const installed = installedAgent(provider, dir, packages)
      try {
        // Without the record nothing uses the files any more, also when some of them cannot be deleted yet.
        await rm(recordPath(dir, provider), { force: true })
      } catch (error) {
        return { ok: false, error: problemText(error, host) }
      }
      if (installed) {
        await rm(installed.root, { recursive: true, force: true }).catch(() => undefined)
      }
      errors.delete(provider)
      publish()
      return { ok: true }
    },
    stop: async () => {
      await Promise.all(VENDOR_PROVIDERS.map(cancel))
    }
  }
}

/** Makes the folder before the host starts, because the host only reads it. */
export function agentsFolder(userDataDir: string): string {
  const dir = join(userDataDir, 'agents')
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    // Adding an agent tries again, and says what is wrong.
  }
  return dir
}
