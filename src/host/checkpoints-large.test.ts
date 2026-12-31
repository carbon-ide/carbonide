import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { initGitProject } from './agent-runs.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'
import { hashFile } from './run-files'

const MIB = 1024 * 1024

/** The size of each output of git that was in memory as a whole. */
const outputs = vi.hoisted((): number[] => [])

vi.mock('./run-git', async (importOriginal) => {
  const original = await importOriginal<typeof import('./run-git')>()
  const gitBytes: typeof original.gitBytes = (...args) => {
    const output = original.gitBytes(...args)
    outputs.push(output?.length ?? 0)
    return output
  }
  return { ...original, gitBytes }
})

it('puts large files back without having all of them in memory at once', () => {
  const { cwd, workspace, checkpoints } = openCheckpoints(initGitProject('one'))
  const sizes = { 'a.bin': 7 * MIB, 'b.bin': 7 * MIB, 'c.bin': 7 * MIB, 'huge.bin': 17 * MIB, 'empty.bin': 0 }
  const files = Object.entries(sizes).map(([name, size], index) => {
    const path = join(cwd, name)
    writeFileSync(path, Buffer.alloc(size, `${index} line\n`))
    return { path, hash: hashFile(path) }
  })
  expect(checkpoints.save(workspace(), 'before')).toEqual({ ok: true })
  files.forEach(({ path }) => rmSync(path))

  expect(checkpoints.restore(workspace(), 'before')).toEqual({ ok: true })
  expect(files.map(({ path }) => hashFile(path))).toEqual(files.map(({ hash }) => hash))
  // Two of the 7 MiB files fit in one read. The largest file is in none.
  expect(outputs.map((size) => Math.round(size / MIB))).toEqual([14, 7])
})
