import type { VendorProvider } from './adapters'

export const AGENT_NAMES: Record<VendorProvider, string> = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor' }

export type AgentWork = {
  step: 'download' | 'unpack'
  /** Null while the size is not known. */
  percent: number | null
}

/** Whether the files of an agent are on this computer. Signing in is a separate matter. */
export type AgentState = {
  provider: VendorProvider
  /** `outdated` needs the versions that this Carbonide was tested with. `broken` misses some of its files. */
  state: 'missing' | 'ready' | 'outdated' | 'broken'
  /** `added` is in the data folder of Carbonide, `own` is the program of the user, and `code` is in `node_modules`. */
  source: 'added' | 'own' | 'code' | null
  version: string | null
  /** The program of the user that an added agent runs with. */
  program: string | null
  /** The version that this Carbonide adds. Null when the agent cannot be added on this system. */
  offered: string | null
  work: AgentWork | null
  /** Why the last try to add it failed. */
  error: string | null
}

/** What the user confirms before anything is downloaded. */
export type AgentOffer = {
  /** The site that the files come from. */
  from: string
  /** Each package with its version. */
  packages: string[]
  /** Null when the site does not say. */
  bytes: number | null
  /** A program that is already installed, with the size of what is still missing. */
  own: { path: string; bytes: number | null } | null
  terms: string
}

export type AgentOfferResult = { ok: true; offer: AgentOffer } | { ok: false; error: string }

export type AgentResult = { ok: true } | { ok: false; error: string; canceled?: true }

/** The page only names one of the three agents. What is downloaded for it, and from where, is fixed. */
export type AgentsApi = {
  list: () => Promise<AgentState[]>
  offer: (provider: VendorProvider) => Promise<AgentOfferResult>
  /** Adds, updates or repairs an agent. `useOwn` keeps the program that is already installed. */
  add: (provider: VendorProvider, useOwn: boolean) => Promise<AgentResult>
  cancel: (provider: VendorProvider) => Promise<void>
  remove: (provider: VendorProvider) => Promise<AgentResult>
  /** Opens the sign-in of the vendor in the browser. Resolves when it is done. */
  signIn: (provider: VendorProvider) => Promise<AgentResult>
  cancelSignIn: (provider: VendorProvider) => Promise<void>
  openTerms: (provider: VendorProvider) => Promise<void>
  onUpdated: (listener: (states: AgentState[]) => void) => () => void
}
