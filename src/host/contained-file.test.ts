import {
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type BigIntStats
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readContainedFile } from './contained-file'

const hooks = vi.hoisted(() => ({
  afterOpen: undefined as (() => void) | undefined,
  beforeRead: undefined as (() => void) | undefined,
  changeStat: undefined as ((stat: BigIntStats) => void) | undefined
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  function changed<T>(stat: T): T {
    if (typeof (stat as BigIntStats).ino === 'bigint') {
      hooks.changeStat?.(stat as BigIntStats)
    }
    return stat
  }
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args)
      hooks.afterOpen?.()
      return fd
    }) as typeof actual.openSync,
    fstatSync: ((...args: Parameters<typeof actual.fstatSync>) =>
      changed(actual.fstatSync(...args))) as typeof actual.fstatSync,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) =>
      changed(actual.lstatSync(...args))) as typeof actual.lstatSync,
    readSync: ((...args: Parameters<typeof actual.readSync>) => {
      hooks.beforeRead?.()
      return actual.readSync(...args)
    }) as typeof actual.readSync,
    // Only Linux can tell the path of an opened file. The other platforms compare the files.
    realpathSync: ((path: string) => {
      if (path.startsWith('/proc/self/fd/')) {
        throw Object.assign(new Error('descriptor path unavailable'), { code: 'ENOENT' })
      }
      return actual.realpathSync(path)
    }) as typeof actual.realpathSync
  }
})

afterEach(() => {
  hooks.afterOpen = undefined
  hooks.beforeRead = undefined
  hooks.changeStat = undefined
})

type Reported = Partial<Pick<BigIntStats, 'ino' | 'dev' | 'mtimeNs' | 'birthtimeNs'>>

/** Makes two files of the same size that report no ID and differ only in what `reported` sets for the first one. */
function makeFiles(firstPath: string, secondPath: string, reported: Reported): void {
  writeFileSync(firstPath, 'first.')
  writeFileSync(secondPath, 'second')
  const firstId = statSync(firstPath, { bigint: true }).ino
  hooks.changeStat = (stat) => {
    const isFirst = stat.ino === firstId
    Object.assign(stat, { ino: 0n, dev: 8n, mtimeNs: 1n, birthtimeNs: 1n }, isFirst ? reported : {})
  }
}

const TIMES: { what: string; reported: Reported }[] = [
  { what: 'modification time', reported: { mtimeNs: 2n } },
  { what: 'creation time', reported: { birthtimeNs: 2n } }
]

describe('readContainedFile on a drive without file IDs', () => {
  for (const { what, reported } of [
    ...TIMES,
    { what: 'file ID', reported: { ino: 7n } },
    { what: 'drive', reported: { dev: 7n } }
  ]) {
    it(`does not read an outside file with another ${what} when its link is replaced after the open`, () => {
      const root = mkdtempSync(join(tmpdir(), 'carbonide-contained-'))
      const outside = join(mkdtempSync(join(tmpdir(), 'carbonide-away-')), 'outside.md')
      const target = join(root, 'AGENTS.md')
      makeFiles(outside, `${target}.tmp`, reported)
      symlinkSync(outside, target)
      hooks.afterOpen = () => {
        hooks.afterOpen = undefined
        rmSync(target)
        renameSync(`${target}.tmp`, target)
      }
      expect(readContainedFile(root, target)).toEqual({ status: 'ok', text: 'second' })
      expect(hooks.afterOpen).toBeUndefined()
    })
  }

  for (const { what, reported } of TIMES) {
    it(`reads the new file when an editor saves one of the same size with another ${what}`, () => {
      const root = mkdtempSync(join(tmpdir(), 'carbonide-contained-'))
      const target = join(root, 'AGENTS.md')
      makeFiles(target, `${target}.tmp`, reported)
      hooks.beforeRead = () => {
        hooks.beforeRead = undefined
        renameSync(`${target}.tmp`, target)
      }
      expect(readContainedFile(root, target)).toEqual({ status: 'ok', text: 'second' })
      expect(hooks.beforeRead).toBeUndefined()
    })
  }
})
