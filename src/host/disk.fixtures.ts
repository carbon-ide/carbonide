type Disk = {
  /** Runs before every change to the disk that goes through the mocked `node:fs`. It can edit files, or throw. */
  before: ((path: string, operation: string, args: unknown[]) => void) | null
  /** Turns a path into the one the disk finds for it, so a test can act out a disk that ignores case. */
  resolve: ((path: string) => string) | null
}

export const disk: Disk = { before: null, resolve: null }

/** For `resolve`: `existsSync` answers false for this path, and other reads fail with another error than ENOENT. */
export function unreadablePath(path: string): string {
  return `${path}\0`
}

const CHANGES = [
  'chmodSync',
  'copyFileSync',
  'fsyncSync',
  'mkdirSync',
  'renameSync',
  'rmSync',
  'rmdirSync',
  'symlinkSync',
  'unlinkSync',
  'writeFileSync'
]
const READS = [
  'accessSync',
  'existsSync',
  'lstatSync',
  'openSync',
  'readFileSync',
  'readdirSync',
  'readlinkSync',
  'realpathSync'
]

/** Hooks can use the disk themselves, so they are off while one of them runs. */
function withoutHooks<T>(work: () => T): T {
  const { before, resolve } = disk
  disk.before = null
  disk.resolve = null
  try {
    return work()
  } finally {
    disk.before = before
    disk.resolve = resolve
  }
}

function pathArguments(operation: string): number[] {
  // The first argument of symlinkSync is the text of the link.
  return operation === 'symlinkSync' ? [1] : ['copyFileSync', 'renameSync'].includes(operation) ? [0, 1] : [0]
}

/**
 * Use as `vi.mock('node:fs', async (original) => (await import('./disk.fixtures')).watchDisk(await original()))`.
 * This module must not import `node:fs`, or the mock and the test would each get their own `disk`.
 */
export function watchDisk(actual: object): object {
  const watched: Record<string, unknown> = { ...actual }
  for (const operation of [...CHANGES, ...READS]) {
    const original = watched[operation] as (...args: unknown[]) => unknown
    const positions = pathArguments(operation)
    watched[operation] = (...args: unknown[]): unknown => {
      const { before, resolve } = disk
      if (before && CHANGES.includes(operation)) {
        withoutHooks(() => before(String(args[positions.at(-1) ?? 0]), operation, args))
      }
      if (resolve) {
        for (const position of positions) {
          const path = args[position]
          if (typeof path === 'string') {
            args[position] = withoutHooks(() => resolve(path))
          }
        }
      }
      // Only a power cut shows whether a flush reached the disk. Hundreds of real ones would only make the tests slow.
      return operation === 'fsyncSync' ? undefined : original(...args)
    }
  }
  return watched
}
