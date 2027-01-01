import { StringDecoder } from 'node:string_decoder'
import { MAP_LOG, MAP_OPENING, seconds } from '../shared/map-log'

/** Shows how a map is loaded in the terminal that Carbonide was started from. */
export function createMapLog(
  write: (line: string) => void,
  now: () => number = () => performance.now(),
  /** Runs when a project is being opened. */
  onOpening: () => void = () => undefined
) {
  /** Whether a project is being opened, so its first map is still to come. */
  let isOpening = false
  /** That map, from when it went to the window until the window shows it. */
  let waiting: { root: string; sentAt: number } | null = null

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
          if (line.startsWith(MAP_OPENING)) {
            isOpening = true
            waiting = null
            onOpening()
          }
          write(line.trimEnd())
        }
      })
    },
    /** The map of the project at `root` goes to the window. */
    sent(root: string): void {
      if (isOpening) {
        isOpening = false
        waiting = { root, sentAt: now() }
      }
    },
    /** The window has the map of `root` on the screen. This can still be the project that was open before. */
    drawn(root: unknown): void {
      if (waiting !== null && waiting.root === root) {
        write(`${MAP_LOG} Shown in the window ${seconds(now() - waiting.sentAt)} later`)
        waiting = null
      }
    }
  }
}
