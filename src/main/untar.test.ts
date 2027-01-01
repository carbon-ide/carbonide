import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { tarball } from './agents.fixtures'
import { ArchiveError, untar } from './untar'

type Entries = Parameters<typeof tarball>[0]

/** Sends the archive in chunks that fit no block. */
async function* chunksOf(data: Buffer, size = 77): AsyncGenerator<Buffer> {
  for (let at = 0; at < data.length; at += size) {
    yield data.subarray(at, at + size)
  }
}

function setup() {
  const parent = mkdtempSync(join(tmpdir(), 'carbonide-untar-'))
  const target = join(parent, 'target')
  const unpack = (entries: Entries): Promise<void> => untar(chunksOf(gunzipSync(tarball(entries))), target)
  return { parent, target, unpack }
}

describe('untar', () => {
  it('unpacks files, also with a long name', async () => {
    const { target, unpack } = setup()
    const long = `package/${'deep/'.repeat(30)}file.js`
    const line = ` path=${long}\n`
    const length = line.length + String(line.length + 3).length
    await unpack([
      { name: 'package/', type: '5' },
      { name: 'package/empty.js' },
      { name: 'package/a/b.js', text: 'b'.repeat(1000) },
      { name: 'PaxHeader/file.js', type: 'x', text: `${length}${line}` },
      { name: 'package/cut', text: 'long' }
    ])
    expect(readFileSync(join(target, 'empty.js'), 'utf8')).toBe('')
    expect(readFileSync(join(target, 'a/b.js'), 'utf8')).toBe('b'.repeat(1000))
    expect(readFileSync(join(target, `${'deep/'.repeat(30)}file.js`), 'utf8')).toBe('long')
  })

  it.each([
    { what: 'a path that leaves the folder', entry: { name: 'package/../../out.js', text: 'x' } },
    { what: 'a Windows path', entry: { name: 'package/..\\..\\out.js', text: 'x' } },
    { what: 'an absolute path', entry: { name: 'package//etc/out.js', text: 'x' } },
    { what: 'a symbolic link', entry: { name: 'package/link', type: '2' } },
    { what: 'a hard link', entry: { name: 'package/link', type: '1' } }
  ])('refuses $what', async ({ entry }) => {
    const { parent, target, unpack } = setup()
    await expect(unpack([entry])).rejects.toThrow(ArchiveError)
    expect(existsSync(target) ? readdirSync(target) : []).toEqual([])
    expect(readdirSync(parent).filter((name) => name !== 'target')).toEqual([])
  })

  it('refuses an archive that is cut or damaged', async () => {
    const { target } = setup()
    const whole = gunzipSync(tarball([{ name: 'package/a.js', text: 'a'.repeat(600) }]))
    await expect(untar(chunksOf(whole.subarray(0, 900)), target)).rejects.toThrow('ends too early')
    const damaged = Buffer.from(whole)
    damaged[3] = 0
    await expect(untar(chunksOf(damaged), target)).rejects.toThrow('damaged')
  })
})
