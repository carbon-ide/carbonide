import { mkdir, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const BLOCK = 512
/** The names of a package are short, so a longer header is not one of npm. */
const MAX_HEADER = 1024 * 1024

export class ArchiveError extends Error {}

/** Reads exact amounts from chunks of any size. */
function createReader(source: AsyncIterable<Uint8Array>) {
  const chunks = source[Symbol.asyncIterator]()
  let rest = Buffer.alloc(0)

  async function fill(): Promise<boolean> {
    const next = await chunks.next()
    if (next.done) {
      return false
    }
    rest = Buffer.from(next.value)
    return true
  }

  /** The next bytes, at most `size` of them. */
  async function some(size: number): Promise<Buffer> {
    while (rest.length === 0) {
      if (!(await fill())) {
        throw new ArchiveError('The archive ends too early.')
      }
    }
    const part = rest.subarray(0, size)
    rest = rest.subarray(part.length)
    return part
  }

  return {
    some,
    exactly: async (size: number): Promise<Buffer> => {
      const parts: Buffer[] = []
      for (let left = size; left > 0; ) {
        const part = await some(left)
        parts.push(part)
        left -= part.length
      }
      return Buffer.concat(parts)
    },
    close: async (): Promise<void> => {
      await chunks.return?.()
    }
  }
}

function text(header: Buffer, start: number, length: number): string {
  const field = header.subarray(start, start + length)
  const end = field.indexOf(0)
  return field.toString('utf8', 0, end < 0 ? length : end)
}

function octal(header: Buffer, start: number, length: number): number {
  const value = text(header, start, length).trim()
  if (!/^[0-7]*$/.test(value)) {
    throw new ArchiveError('The archive has a number that cannot be read.')
  }
  return value === '' ? 0 : parseInt(value, 8)
}

function checkSum(header: Buffer): void {
  let sum = 0
  header.forEach((byte, index) => {
    // The sum itself counts as spaces.
    sum += index >= 148 && index < 156 ? 32 : byte
  })
  if (sum !== octal(header, 148, 8)) {
    throw new ArchiveError('The archive is damaged.')
  }
}

/** The path in an extended header, which has lines such as `30 path=package/a.js`. */
function extendedPath(data: Buffer): string | null {
  let found: string | null = null
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(32, at)
    const length = space < 0 ? NaN : Number(data.toString('utf8', at, space))
    if (!Number.isInteger(length) || length <= space - at || at + length > data.length) {
      throw new ArchiveError('The archive has a header that cannot be read.')
    }
    const line = data.toString('utf8', space + 1, at + length - 1)
    if (line.startsWith('path=')) {
      found = line.slice('path='.length)
    }
    at += length
  }
  return found
}

/** The path below the first folder, as npm unpacks it. Nothing may leave the target folder. */
function safeParts(name: string): string[] {
  const [, ...parts] = name.split('/')
  if (parts.length === 0 || parts.some((part) => part === '' || part === '.' || part === '..' || /[\\:\0]/.test(part))) {
    throw new ArchiveError(`The archive has a file with the path ${name}, which is not allowed.`)
  }
  return parts
}

/** Unpacks the files of an npm package into `target`. Nothing in the package runs. */
export async function untar(
  source: AsyncIterable<Uint8Array>,
  target: string,
  options: { programs?: string[]; signal?: AbortSignal } = {}
): Promise<void> {
  const reader = createReader(source)
  let longName: string | null = null
  try {
    for (;;) {
      options.signal?.throwIfAborted()
      const header = await reader.exactly(BLOCK)
      if (header.every((byte) => byte === 0)) {
        return
      }
      checkSum(header)
      const size = octal(header, 124, 12)
      const padding = (BLOCK - (size % BLOCK)) % BLOCK
      const type = String.fromCharCode(header[156] ?? 0)
      if (type === 'x' || type === 'g' || type === 'L') {
        if (size > MAX_HEADER) {
          throw new ArchiveError('The archive has a header that is too long.')
        }
        const data = await reader.exactly(size)
        await reader.exactly(padding)
        if (type === 'x') {
          longName = extendedPath(data) ?? longName
        } else if (type === 'L') {
          longName = text(data, 0, data.length)
        }
        continue
      }
      const prefix = text(header, 345, 155)
      const name: string = longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100))
      longName = null
      if (type === '5') {
        await reader.exactly(size + padding)
        continue
      }
      if (type !== '0' && type !== '\0') {
        throw new ArchiveError(`The archive has a link or a device at ${name}, which is not allowed.`)
      }
      const parts = safeParts(name)
      const path = join(target, ...parts)
      const runs = (octal(header, 100, 8) & 0o111) !== 0 || options.programs?.includes(parts.join('/'))
      await mkdir(dirname(path), { recursive: true })
      const file = await open(path, 'w', runs ? 0o755 : 0o644)
      try {
        for (let left = size; left > 0; ) {
          options.signal?.throwIfAborted()
          const part = await reader.some(left)
          await file.writeFile(part)
          left -= part.length
        }
      } finally {
        await file.close()
      }
      await reader.exactly(padding)
    }
  } finally {
    await reader.close()
  }
}
