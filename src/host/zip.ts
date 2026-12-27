import type { ZipEntry } from '../shared/workspace'

const END_SIGNATURE = 0x06054b50
const ENTRY_SIGNATURE = 0x02014b50
const END_LENGTH = 22
const ENTRY_LENGTH = 46
const MAX_COMMENT = 0xffff
const UTF8_FLAG = 0x0800
export const MAX_ZIP_ENTRIES = 5000

/** Lists the files of a ZIP archive without unpacking any of them. Null when the list cannot be read. */
export function readZipEntries(zip: Buffer): ZipEntry[] | null {
  let end = zip.length - END_LENGTH
  const first = Math.max(0, end - MAX_COMMENT)
  while (end >= first && zip.readUInt32LE(end) !== END_SIGNATURE) {
    end -= 1
  }
  if (end < first || end < 0) {
    return null
  }
  const count = zip.readUInt16LE(end + 10)
  let offset = zip.readUInt32LE(end + 16)
  const entries: ZipEntry[] = []
  for (let index = 0; index < count && entries.length < MAX_ZIP_ENTRIES; index += 1) {
    if (offset + ENTRY_LENGTH > end || zip.readUInt32LE(offset) !== ENTRY_SIGNATURE) {
      return null
    }
    const nameLength = zip.readUInt16LE(offset + 28)
    const nameStart = offset + ENTRY_LENGTH
    const encoding = zip.readUInt16LE(offset + 8) & UTF8_FLAG ? 'utf8' : 'latin1'
    entries.push({
      path: zip.toString(encoding, nameStart, nameStart + nameLength),
      size: zip.readUInt32LE(offset + 24)
    })
    offset = nameStart + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32)
  }
  return entries
}
