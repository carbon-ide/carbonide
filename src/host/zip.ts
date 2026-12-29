import type { ZipEntry } from '../shared/workspace'

const END_SIGNATURE = 0x06054b50
const ENTRY_SIGNATURE = 0x02014b50
const END_LENGTH = 22
const ENTRY_LENGTH = 46
const MAX_COMMENT = 0xffff
const UTF8_FLAG = 0x0800
export const MAX_ZIP_ENTRIES = 5000

/** The upper half of CP437, which ZIP uses for every name without the UTF-8 flag. The lower half is ASCII. */
const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0'

function readName(bytes: Buffer, isUtf8: boolean): string {
  return isUtf8
    ? bytes.toString('utf8')
    : Array.from(bytes, (byte) => (byte < 0x80 ? String.fromCharCode(byte) : CP437[byte - 0x80])).join('')
}

/** Lists the files of a ZIP archive without unpacking any of them. Null when the list cannot be read. */
export function readZipEntries(zip: Buffer): ZipEntry[] | null {
  const last = zip.length - END_LENGTH
  const ends: number[] = []
  for (let at = Math.max(0, last - MAX_COMMENT); at <= last; at += 1) {
    if (zip.readUInt32LE(at) === END_SIGNATURE) {
      ends.push(at)
    }
  }
  // The comment is the last thing in an archive, and it can have the bytes of an end record in it. The real record comes
  // before it and has its exact length. Without such a record, there are other bytes after the archive.
  const exact = ends.filter((end) => end + END_LENGTH + zip.readUInt16LE(end + 20) === zip.length)
  for (const end of [...exact, ...ends.reverse()]) {
    const entries = readDirectory(zip, end)
    if (entries) {
      return entries
    }
  }
  return null
}

function readDirectory(zip: Buffer, end: number): ZipEntry[] | null {
  const count = zip.readUInt16LE(end + 10)
  const size = zip.readUInt32LE(end + 12)
  let offset = zip.readUInt32LE(end + 16)
  // Some tools leave the size out. The directory still ends before the end record then.
  const limit = size > 0 ? offset + size : end
  // The end record of an empty archive points to itself. Others without files are bytes that only look like one.
  if (limit > end || (count === 0 && offset !== end)) {
    return null
  }
  const entries: ZipEntry[] = []
  for (let index = 0; index < count && entries.length < MAX_ZIP_ENTRIES; index += 1) {
    if (offset + ENTRY_LENGTH > limit || zip.readUInt32LE(offset) !== ENTRY_SIGNATURE) {
      return null
    }
    const nameStart = offset + ENTRY_LENGTH
    const nameEnd = nameStart + zip.readUInt16LE(offset + 28)
    const next = nameEnd + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32)
    if (next > limit) {
      return null
    }
    entries.push({
      path: readName(zip.subarray(nameStart, nameEnd), (zip.readUInt16LE(offset + 8) & UTF8_FLAG) !== 0),
      size: zip.readUInt32LE(offset + 24)
    })
    offset = next
  }
  return entries
}
