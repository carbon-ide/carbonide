import { StringDecoder } from 'node:string_decoder'
import { MAP_LOG,MAP_OPENING, seconds } from '../shared/map-log'

/** Shows how a map is loaded in the terminal that Carbonide was started from. */
export function createMapLog(write: (line: string) => void, now: () => number = () => performance.now()) {
  /** Whether a project is being opened, so its first map is still to come. */
  let isOpening = false
  /** When that map went to the window. */
  let sentAt: number | null = null

  return {
    /** Passes the lines about the map on. Other output of the host is only kept for a crash file. */
    follow(output: NodeJS.ReadableStream | null | undefined): void {
      // A part of the output can end inside a character.
      const decoder = new StringDecoder('utf8')
      let rest = ''
      output?.on('data', (data: Buffer | string) => {
        const lines = (rest + (typeof data === 'string' ? data : decoder.write(data))).split('\n')
        rest = lines.pop() ?? ''
        for (const line of lines.filter((text) => text.startsWith(MAP_LOG))) {
          isOpening ||= line.startsWith(MAP_OPENING)
          write(line.trimEnd())
        }
      })
    },
    /** A map goes to the window. */
    sent(): void {
      if (isOpening) {
        isOpening = false
        sentAt = now()
      }
    },
    /** The window has a map on the screen. */
    drawn(): void {
      if (sentAt !== null) {
        write(`${MAP_LOG} Shown in the window ${seconds(now() - sentAt)} later`)
        sentAt = null
      }
    }
  }
}
