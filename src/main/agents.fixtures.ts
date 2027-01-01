import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import type { AgentPackage } from '../host/agent-folder'

type Entry = { name: string; text?: string; type?: string; mode?: number }

/** An archive as npm makes it, with every file below `package/`. */
export function tarball(entries: Entry[]): Buffer {
  const blocks = entries.flatMap(({ name, text = '', type = '0', mode = 0o644 }) => {
    const data = Buffer.from(text)
    const header = Buffer.alloc(512)
    header.write(name, 0, 100)
    header.write(mode.toString(8).padStart(7, '0'), 100)
    header.write(data.length.toString(8).padStart(11, '0'), 124)
    header.write('        ', 148)
    header.write(type, 156)
    header.write('ustar\0' + '00', 257)
    const sum = header.reduce((total, byte) => total + byte, 0)
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    return [header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]
  })
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

export function packageOf(name: string, version: string, archive: Buffer, more: Partial<AgentPackage> = {}): AgentPackage {
  return { name, version, integrity: `sha512-${createHash('sha512').update(archive).digest('base64')}`, ...more }
}

/** Stands in for the registry of npm. */
export async function startRegistry() {
  const files = new Map<string, Buffer>()
  const asked: string[] = []
  const answers = new Map<string, (request: IncomingMessage, response: ServerResponse) => void>()
  const server = createServer((request, response) => {
    const path = request.url ?? ''
    asked.push(`${request.headers.range === 'bytes=0-0' ? 'SIZE' : request.method} ${path}`)
    const file = files.get(path)
    const answer = answers.get(path)
    if (answer) {
      answer(request, response)
    } else if (!file) {
      response.writeHead(404).end()
    } else {
      // The real registry names no size in its answer to HEAD, so this one takes only GET.
      const start = request.headers.range === 'bytes=0-0'
      response.writeHead(start ? 206 : 200, start ? { 'content-range': `bytes 0-0/${file.length}` } : { 'content-length': file.length })
      response.end(start ? file.subarray(0, 1) : file)
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked,
    /** What to answer for a path, in place of its file. */
    answers,
    put: ({ name, version }: AgentPackage, archive: Buffer): string => {
      const path = `/${name}/-/${name.split('/').at(-1)}-${version}.tgz`
      files.set(path, archive)
      return path
    },
    close: async (): Promise<void> => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
