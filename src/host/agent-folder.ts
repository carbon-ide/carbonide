import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { VendorProvider } from '../shared/adapters'
import packageList from './agent-packages.json'

/** Tells the host where the main process puts the agents that the user adds. */
export const AGENTS_DIR = 'CARBONIDE_AGENTS_DIR'

export type AgentPackage = {
  name: string
  version: string
  /** The sha512 hash of its archive, as npm writes it. */
  integrity: string
  /** Its folder in `node_modules`, when that is not its name. */
  folder?: string
  /** The file of the SDK that the host loads. */
  main?: string
  /** The files that have to be allowed to run. */
  programs?: string[]
}

export type AgentPackages = {
  version: string
  common: AgentPackage[]
  /** One of these has the programs for the system. */
  platforms: Partial<Record<string, AgentPackage>>
}

export type AgentPackageList = Record<VendorProvider, AgentPackages>

/** The only packages that Carbonide downloads. `npm run agents:list` writes this file. */
export const AGENT_PACKAGES: AgentPackageList = packageList

/** What the main process writes once all files of an agent are in place. Without it, the files are not used. */
export type AgentRecord = {
  version: string
  /** The name of the folder with its `node_modules`. */
  folder: string
  /** Each package as `name@version`. */
  packages: string[]
  /** The program of the user, when it takes the place of the one in the package. */
  program: string | null
}

export type InstalledAgent = AgentRecord & { state: 'ready' | 'outdated' | 'broken'; root: string }

let usesMusl: boolean | undefined

function isMusl(): boolean {
  if (usesMusl === undefined) {
    const { header } = process.report.getReport() as { header?: { glibcVersionRuntime?: string } }
    usesMusl = header?.glibcVersionRuntime === undefined
  }
  return usesMusl
}

export function platformPackage(
  { platforms }: AgentPackages,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): AgentPackage | null {
  const key = `${platform}-${arch}`
  const musl = platform === 'linux' && platforms[`${key}-musl`] && isMusl() ? platforms[`${key}-musl`] : undefined
  return musl ?? platforms[key] ?? null
}

export function packageId({ name, version }: AgentPackage): string {
  return `${name}@${version}`
}

export function packageDir(root: string, { name, folder }: AgentPackage): string {
  return join(root, 'node_modules', folder ?? name)
}

export function recordPath(dir: string, provider: VendorProvider): string {
  return join(dir, `${provider}.json`)
}

function readRecord(dir: string, provider: VendorProvider): AgentRecord | null {
  try {
    const record = JSON.parse(readFileSync(recordPath(dir, provider), 'utf8')) as Partial<AgentRecord>
    const { version, folder, packages, program } = record
    return typeof version === 'string' &&
      typeof folder === 'string' &&
      // The folder is always one that Carbonide made here.
      /^[\w-]+$/.test(folder) &&
      Array.isArray(packages) &&
      (program === null || typeof program === 'string')
      ? { version, folder, packages, program }
      : null
  } catch {
    return null
  }
}

/** The agent that the user added, or null. It can only be used when its state is `ready`. */
export function installedAgent(
  provider: VendorProvider,
  dir: string | undefined = process.env[AGENTS_DIR],
  list: AgentPackageList = AGENT_PACKAGES
): InstalledAgent | null {
  const record = dir ? readRecord(dir, provider) : null
  if (!dir || !record) {
    return null
  }
  const root = join(dir, record.folder)
  const own = platformPackage(list[provider])
  const wanted = [...list[provider].common, ...(own && record.program === null ? [own] : [])]
  const same = wanted.length === record.packages.length && wanted.every((entry) => record.packages.includes(packageId(entry)))
  if (!same) {
    return { ...record, root, state: 'outdated' }
  }
  const files = wanted.flatMap((entry) =>
    ['package.json', ...(entry.main ? [entry.main] : []), ...(entry.programs ?? [])].map((file) => join(packageDir(root, entry), file))
  )
  const complete = [...files, ...(record.program === null ? [] : [record.program])].every((file) => existsSync(file))
  return { ...record, root, state: complete ? 'ready' : 'broken' }
}

/** The added agent when it can be used now. */
export function readyAgent(provider: VendorProvider): InstalledAgent | null {
  const installed = installedAgent(provider)
  return installed?.state === 'ready' ? installed : null
}

/** The SDK file of an added agent, or null when the host has to use the one in `node_modules`. */
export function agentSdk(provider: VendorProvider): string | null {
  const agent = readyAgent(provider)
  const sdk = AGENT_PACKAGES[provider].common.find(({ main }) => main)
  return agent && sdk?.main ? join(packageDir(agent.root, sdk), sdk.main) : null
}

/** The program of an added agent: its own, or the one of the user. */
export function agentProgram(provider: VendorProvider): string | null {
  const agent = readyAgent(provider)
  const own = platformPackage(AGENT_PACKAGES[provider])
  if (!agent) {
    return null
  }
  return agent.program ?? (own?.programs?.[0] ? join(packageDir(agent.root, own), own.programs[0]) : null)
}
