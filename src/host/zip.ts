import type { ZipEntry } from '../shared/workspace'

const END_SIGNATURE = 0x06054b50
const ENTRY_SIGNATURE = 0x02014b50
const ZIP64_END_SIGNATURE = 0x06064b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
const END_LENGTH = 22
const ENTRY_LENGTH = 46
const ZIP64_END_LENGTH = 56
const ZIP64_LOCATOR_LENGTH = 20
const MAX_COMMENT = 0xffff
const UTF8_FLAG = 0x0800
export const MAX_ZIP_ENTRIES = 5000
/** A made-up archive can have thousands of end records, and each one can lead to a directory that breaks off late. */
const MAX_READ_ENTRIES = 10 * MAX_ZIP_ENTRIES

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
  const budget = { entries: MAX_READ_ENTRIES }
  for (const end of new Set([...exact, ...ends.reverse()])) {
    const entries = readDirectory(zip, end, budget)
    if (entries) {
      return entries
    }
  }
  return null
}

/** An archive in the ZIP64 format has two more records between its directory and the end record. */
function isZip64End(zip: Buffer, offset: number, end: number): boolean {
  const locator = offset + ZIP64_END_LENGTH
  return (
    locator + ZIP64_LOCATOR_LENGTH === end &&
    zip.readUInt32LE(offset) === ZIP64_END_SIGNATURE &&
    zip.readUInt32LE(locator) === ZIP64_LOCATOR_SIGNATURE
  )
}

/** Null when there is no whole directory for this end record, or when the budget is used up. */
function readDirectory(zip: Buffer, end: number, budget: { entries: number }): ZipEntry[] | null {
  const count = zip.readUInt16LE(end + 10)
  const size = zip.readUInt32LE(end + 12)
  let offset = zip.readUInt32LE(end + 16)
  // Some tools leave the size out. The directory still ends before the end record then.
  const limit = size > 0 ? offset + size : end
  // The directory of an empty archive starts where its end records do. Others without files are bytes that only look like
  // an end record.
  if (limit > end || (count === 0 && offset !== end && !isZip64End(zip, offset, end))) {
    return null
  }
  // The names are read only when the whole directory is there. They can be long, and many end records can lead to the
  // same broken directory.
  const found: Array<{ at: number; nameEnd: number }> = []
  for (let index = 0; index < count && found.length < MAX_ZIP_ENTRIES; index += 1) {
    if (budget.entries === 0 || offset + ENTRY_LENGTH > limit || zip.readUInt32LE(offset) !== ENTRY_SIGNATURE) {
      return null
    }
    budget.entries -= 1
    const nameEnd = offset + ENTRY_LENGTH + zip.readUInt16LE(offset + 28)
    const next = nameEnd + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32)
    if (next > limit) {
      return null
    }
    found.push({ at: offset, nameEnd })
    offset = next
  }
  return found.map(({ at, nameEnd }) => ({
    path: readName(zip.subarray(at + ENTRY_LENGTH, nameEnd), (zip.readUInt16LE(at + 8) & UTF8_FLAG) !== 0),
    size: zip.readUInt32LE(at + 24)
  }))
}
