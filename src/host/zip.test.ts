import { describe, expect, it, vi } from 'vitest'
import { MAX_ZIP_ENTRIES, readZipEntries } from './zip'

type Entry = { name: Buffer; flags?: number; extraLength?: number }

function directoryOf(entries: Entry[]): Buffer {
  return Buffer.concat(
    entries.flatMap(({ name, flags = 0, extraLength = 0 }) => {
      const entry = Buffer.alloc(46)
      entry.writeUInt32LE(0x02014b50, 0)
      entry.writeUInt16LE(flags, 8)
      entry.writeUInt32LE(7, 24)
      entry.writeUInt16LE(name.length, 28)
      entry.writeUInt16LE(extraLength, 30)
      return [entry, name]
    })
  )
}

function endOf(count: number, size: number, comment: Buffer = Buffer.alloc(0)): Buffer {
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(size, 12)
  end.writeUInt16LE(comment.length, 20)
  return Buffer.concat([end, comment])
}

function zipOf(entries: Entry[], comment: Buffer = Buffer.alloc(0)): Buffer {
  const directory = directoryOf(entries)
  return Buffer.concat([directory, endOf(entries.length, directory.length, comment)])
}

const named = (name: string): Entry => ({ name: Buffer.from(name) })
const paths = (zip: Buffer): string[] | undefined => readZipEntries(zip)?.map(({ path }) => path)

describe('readZipEntries', () => {
  it('reads names without the UTF-8 flag as CP437', () => {
    const name = Buffer.from([0x81, 0x62, 0x65, 0x72, 0x2e, 0x74, 0x78, 0x74])
    expect(paths(zipOf([{ name }]))).toEqual(['über.txt'])
    expect(paths(zipOf([{ name: Buffer.from([0x80, 0xe1, 0xff]) }]))).toEqual(['Çß\u00a0'])
    expect(paths(zipOf([{ name: Buffer.from('über.txt'), flags: 0x0800 }]))).toEqual(['über.txt'])
  })

  it('refuses an entry that does not fit into the directory', () => {
    expect(readZipEntries(zipOf([named('a.txt')]))).toEqual([{ path: 'a.txt', size: 7 }])
    expect(readZipEntries(zipOf([named('a.txt'), { ...named('b.txt'), extraLength: 1 }]))).toBeNull()
    const long = zipOf([named('a.txt')])
    long.writeUInt16LE(20, 28)
    expect(readZipEntries(long)).toBeNull()
  })

  it.each([
    ['whose comment ends too early', Buffer.concat([endOf(0, 0), Buffer.from('more')])],
    ['that looks complete', endOf(0, 0)]
  ])('does not take an end record inside the comment %s', (_name, comment) => {
    expect(paths(zipOf([named('a.txt')], comment))).toEqual(['a.txt'])
  })

  it('does not take an end record inside a stored file', () => {
    const directory = directoryOf([named('a.txt')])
    const stored = endOf(0, 0)
    const end = endOf(1, directory.length)
    // Every stored file has a header before its content.
    const header = Buffer.alloc(30)
    end.writeUInt32LE(header.length + stored.length, 16)
    // The comment of the stored record would reach the end of the archive.
    stored.writeUInt16LE(directory.length + end.length, 20)
    expect(paths(Buffer.concat([header, stored, directory, end]))).toEqual(['a.txt'])
  })

  it('reads an empty archive in the ZIP64 format', () => {
    const [record, locator] = [Buffer.alloc(56), Buffer.alloc(20)]
    record.writeUInt32LE(0x06064b50, 0)
    record.writeUInt32LE(44, 4)
    locator.writeUInt32LE(0x07064b50, 0)
    expect(paths(Buffer.concat([record, locator, endOf(0, 0)]))).toEqual([])
    expect(readZipEntries(Buffer.concat([record, Buffer.alloc(20), endOf(0, 0)]))).toBeNull()
  })

  it('does not read a broken directory again for each of many end records', () => {
    const directory = directoryOf(Array.from({ length: MAX_ZIP_ENTRIES - 1 }, () => named('a')))
    const ends = Array.from({ length: 100 }, () => endOf(MAX_ZIP_ENTRIES, directory.length))
    const zip = Buffer.concat([directory, ...ends])
    const read = vi.spyOn(zip, 'readUInt16LE')
    expect(readZipEntries(zip)).toBeNull()
    // Each entry has three lengths, and each end record has a few numbers of its own.
    expect(read.mock.calls.length).toBeLessThanOrEqual(3 * 10 * MAX_ZIP_ENTRIES + 10 * ends.length)
  })

  it('does not read the long names of a broken directory', () => {
    const directory = directoryOf(Array.from({ length: 4 }, () => ({ name: Buffer.alloc(65_000, 0x80) })))
    const ends = Array.from({ length: 2900 }, () => endOf(5, directory.length))
    const zip = Buffer.concat([directory, ...ends])
    const readNames = vi.spyOn(zip, 'subarray')
    expect(readZipEntries(zip)).toBeNull()
    expect(readNames).not.toHaveBeenCalled()
  })

  it('still reads an archive with other bytes after its end', () => {
    expect(paths(Buffer.concat([zipOf([named('a.txt')]), Buffer.from('\n')]))).toEqual(['a.txt'])
    expect(paths(zipOf([]))).toEqual([])
    expect(readZipEntries(Buffer.from('no archive'))).toBeNull()
  })
})
