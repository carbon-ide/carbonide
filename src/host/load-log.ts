import { MAP_LOG, MAP_OPENING, seconds } from '../shared/map-log'

/** The parts of a load, in the order in which they run. */
export type LoadStep = 'list' | 'read' | 'parse' | 'connect' | 'links' | 'middleware' | 'finish'

/** Says how far a step is. It ends when `done` reaches `total`. */
export type LoadReport = (step: LoadStep, done: number, total: number) => void

const TEXT: Record<LoadStep, { doing: string; done: string; unit: string }> = {
  list: { doing: 'Listing the files', done: 'Listed the files', unit: 'files' },
  read: { doing: 'Reading the files', done: 'Read the files', unit: 'files' },
  parse: { doing: 'Parsing the code', done: 'Parsed the code', unit: 'files' },
  connect: { doing: 'Connecting the code', done: 'Connected the code', unit: 'functions' },
  links: { doing: 'Following the links', done: 'Followed the links', unit: 'pages and layouts' },
  middleware: { doing: 'Reading the middleware', done: 'Read the middleware', unit: 'pages' },
  finish: { doing: 'Finishing the map', done: 'Finished the map', unit: 'nodes' }
}

/** A step that runs longer says so this often. */
const EVERY_MS = 1000

const count = (value: number): string => value.toLocaleString('en-US')

export type LoadLog = {
  report: LoadReport
  /** `changed` is for a saved map, with the number of files that are different now. `parsed` is for all other ones. */
  end: (result: { nodes: number; edges: number; changed?: number; parsed?: number } | { error: string }) => void
}

/** The name of a folder can have control characters, which could clear the terminal or end the line. */
export const plainLine = (text: string): string => text.replace(/[\p{Cc}\u2028\u2029]/gu, ' ')

/**
 * Writes what a load of the map is doing and how long each step takes. A load after a change of a file writes only its
 * last line, because there is one for every save.
 */
export function createLoadLog(
  write: (line: string) => void,
  { name, isReload, now = () => performance.now() }: { name: string; isReload: boolean; now?: () => number }
): LoadLog {
  const start = now()
  let stepStart = start
  let written = start
  const put = (text: string): void => write(plainLine(text))
  const line = (text: string): void => put(`${MAP_LOG} ${text}`)
  if (!isReload) {
    put(`${MAP_OPENING} ${name}`)
  }
  return {
    report(step, done, total) {
      const at = now()
      const { doing, done: ended, unit } = TEXT[step]
      if (done >= total) {
        if (!isReload) {
          line(`${ended}: ${count(total)} ${unit} in ${seconds(at - stepStart)}`)
        }
        stepStart = at
        written = at
      } else if (!isReload && at - written >= EVERY_MS) {
        line(`${doing}: ${count(done)} of ${count(total)} ${unit} (${seconds(at - stepStart)})`)
        written = at
      }
    },
    end(result) {
      const took = seconds(now() - start)
      if ('error' in result) {
        line(`${name} could not be read after ${took}: ${result.error}`)
        return
      }
      const files = (number: number): string => `${count(number)} ${number === 1 ? 'file' : 'files'}`
      if (result.changed === 0) {
        line('No file changed, so the saved map is used and the code is not parsed')
      } else if (result.changed !== undefined) {
        line(`${files(result.changed)} changed, so the saved map of ${name} is shown after ${took} until the new one is ready`)
        return
      }
      const memory = Math.round(process.memoryUsage().rss / 1024 / 1024)
      const size = `${count(result.nodes)} nodes and ${count(result.edges)} connections`
      const parsed = isReload && result.parsed !== undefined ? `${files(result.parsed)} parsed again, ` : ''
      line(`${isReload ? 'Read' : 'Ready:'} ${name}${isReload ? ' again' : ''} in ${took}, ${parsed}${size}, ${count(memory)} MB of memory`)
    }
  }
}
