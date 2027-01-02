// What is done and timed in one start of an editor. It only uses the text on the screen, so it is the same for each editor.
import { wait } from '../perf-host.mjs'
import { MARKS } from './projects.mjs'

/** The codes of these keys on every Mac. */
const KEYS = { o: 31, g: 5, return: 36, f12: 111 }
/** More than the file has. */
const TO_THE_END = 2000
/** An editor can miss a click while it still loads, so each one is done again after this. */
const AGAIN_MS = 1000
/** An editor that is not ready yet can also forget the question for a definition. */
const ASK_AGAIN_MS = 500

/** Without what the reader of the screen mixes up, such as the letter O and a zero. */
const plain = (text) => text.toLowerCase().replace(/[i1|!]/g, 'l').replace(/0/g, 'o').replace(/[^a-z2-9]/g, '')

/** The line with this text, as a place on the screen. */
export const lineWith = (look, text) => look.lines.find((line) => plain(line.text).includes(plain(text))) ?? null

/** The place of a word, in any line or in the one with `beside`. */
export function wordWith(look, text, beside = text) {
  for (const line of look.lines.filter((entry) => plain(entry.text).includes(plain(beside)))) {
    const word = line.words.find((entry) => plain(entry.text).includes(plain(text)))
    if (word) {
      return word
    }
  }
  return lineWith(look, beside)
}

/** A word on its own, and not as a part of another one. */
const hasWord = (look, text) => look.lines.some((line) => line.words.some((word) => plain(word.text) === plain(text)))

/** The dialog that opens a folder names the project too. */
const hasDialog = (look) => hasWord(look, 'Cancel')
const showsProject = (look, project) => lineWith(look, project) !== null && !hasDialog(look)
/** The switch between both views is above the map, and is drawn together with it. */
const showsMap = (look) => hasWord(look, 'Flow') && lineWith(look, 'Loading map') === null

/**
 * Waits until the screen shows something, and gives the time of that picture. `act` is done again and again until then.
 * Gives null after the limit.
 */
export async function until(screen, find, { from, limitMs, act, everyMs = AGAIN_MS, now = Date.now }) {
  const startedAt = now()
  let actedAt = -Infinity
  for (;;) {
    const look = screen.latest()
    const found = look && look.at >= from ? find(look) : null
    if (found) {
      return { at: look.at, error: look.at - Math.max(from, look.since), found }
    }
    if (now() - startedAt >= limitMs) {
      return null
    }
    if (act && now() - actedAt >= everyMs) {
      await act()
      actedAt = now()
    }
    await screen.change(Math.min(everyMs, 250))
  }
}

/**
 * Times are in milliseconds from the start. A step that was not reached is null, and so are the ones after it. `error` is
 * how much too long a time can be.
 */
function record(from) {
  const times = { window: null, files: null, understood: null, error: 0, isComplete: false }
  return {
    times,
    set(name, step) {
      times[name] = Math.round(step.at - from)
      times.error = Math.max(times.error, Math.round(step.error))
    }
  }
}

/** Opens a file, scrolls to its end, and goes to a function of another file. The map of Carbonide has a start of its own. */
export async function measureUse(screen, { from, project, limitMs, asksDefinition, now }) {
  const { times, set } = record(from)
  const step = (find, options) => until(screen, find, { from, limitMs, now, ...options })

  const window = await step((look) => showsProject(look, project))
  if (!window) {
    return times
  }
  set('window', window)

  const row = await step((look) => wordWith(look, MARKS.file))
  const click = ({ x, y }) => screen.command('click', { x, y })
  // The row can move while the window still opens, so each click goes to where it is now.
  const clickFile = () => click(wordWith(screen.latest(), MARKS.file) ?? row.found)
  const opened = row && (await step((look) => lineWith(look, MARKS.start), { act: clickFile }))
  const { x, y } = opened?.found ?? {}
  const scrolled = opened && (await step((look) => wordWith(look, MARKS.call, MARKS.end), { act: () => screen.command('scroll', { x, y, lines: TO_THE_END }) }))
  if (!scrolled) {
    return times
  }
  set('files', scrolled)

  if (asksDefinition) {
    await click(scrolled.found)
    const reached = await step((look) => lineWith(look, MARKS.definition), { act: () => screen.command('key', { code: KEYS.f12 }), everyMs: ASK_AGAIN_MS })
    if (!reached) {
      return times
    }
    set('understood', reached)
  }
  times.isComplete = true
  return times
}

/** Waits for the map of Carbonide, and touches nothing. An open file would cover the map. */
export async function measureMap(screen, { from, project, limitMs, now }) {
  const { times, set } = record(from)
  const window = await until(screen, (look) => showsProject(look, project), { from, limitMs, now })
  if (window) {
    set('window', window)
    const map = await until(screen, (look) => showsProject(look, project) && showsMap(look), { from, limitMs, now })
    if (map) {
      set('understood', map)
      times.isComplete = true
    }
  }
  return times
}

/** Opens a folder in the app in front, with the dialog of macOS. Gives the time of the last key, which opens it. */
export async function openFolder(screen, path, { sleep = wait, now = Date.now } = {}) {
  const key = (code, options) => screen.command('key', { code, ...options })
  await key(KEYS.o, { command: true })
  await sleep(2000)
  await key(KEYS.g, { command: true, shift: true })
  await sleep(1000)
  await screen.command('type', { text: path })
  await sleep(1000)
  await key(KEYS.return)
  await sleep(2000)
  const from = now()
  await key(KEYS.return)
  return from
}
