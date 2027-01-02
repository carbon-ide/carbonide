import { describe, expect, it } from 'vitest'
import { MARKS } from './projects.mjs'
import { measureMap, measureUse, openFolder, until, wordWith } from './trial.mjs'

const PROJECT = 'opentest-small'
/** Each word has a place of its own, 10 points from the last one. */
const line = (text, y = 0) => ({ text, x: 0, y, words: text.split(' ').map((word, index) => ({ text: word, x: index * 10, y })) })

/**
 * An editor with a clock of its own. `shows` gives its lines at a time, and after what was done to it. A new picture comes
 * every 50 ms, and 20 ms before it there was one that nobody read.
 */
function fakeEditor(shows) {
  let time = 1000
  const done = []
  return {
    done,
    now: () => time,
    latest: () => ({ at: time, since: time - 20, lines: shows(time, done.map(({ name }) => name)).map((text, index) => line(text, index * 20)) }),
    change: async () => {
      time += 50
    },
    command: async (name, options) => {
      done.push({ name, ...options })
    }
  }
}

const TREE = [`EXPLORER ${PROJECT}`, 'app', MARKS.file]
const START = `1 // ${MARKS.start}`
const END = `403 export const answer = ${MARKS.call}() // ${MARKS.end}`
const countOf = (done, name) => done.filter((entry) => entry === name).length

const use = (screen, more) => measureUse(screen, { from: 1000, project: PROJECT, limitMs: 5000, asksDefinition: true, now: screen.now, ...more })

describe('one start of an editor', () => {
  it('times each step by the picture that shows it', async () => {
    const screen = fakeEditor((time, done) => {
      if (time < 1200) return []
      if (time < 1400) return [PROJECT]
      if (!done.includes('click')) return TREE
      if (!done.includes('scroll')) return [...TREE, START]
      return countOf(done, 'key') < 3 ? [...TREE, END] : [...TREE, `// ${MARKS.definition}`]
    })
    const times = await use(screen)
    expect(times).toMatchObject({ window: 200, files: 500, error: 20, isComplete: true })
    // Asked three times, half a second apart.
    expect(times.understood).toBeGreaterThanOrEqual(1500)
    expect(screen.done.map(({ name }) => name)).toEqual(['click', 'scroll', 'click', 'key', 'key', 'key'])
    // The file in the tree, and the function in the last line.
    expect(screen.done[0]).toMatchObject({ x: 0, y: 40 })
    expect(screen.done[2]).toMatchObject({ x: 50, y: 60 })
  })

  it('clicks again when the editor missed the first click', async () => {
    const screen = fakeEditor((_time, done) => {
      if (done.includes('scroll')) return [PROJECT, END]
      return countOf(done, 'click') < 2 ? TREE : [PROJECT, START]
    })
    const times = await use(screen, { asksDefinition: false })
    expect(times).toMatchObject({ understood: null, isComplete: true })
    expect(times.files).toBeGreaterThanOrEqual(1000)
  })

  it('clicks where the file is now when its row moved', async () => {
    const moved = [PROJECT, 'A new bar', ...TREE.slice(1)]
    const screen = fakeEditor((_time, done) => {
      if (done.includes('scroll')) return [PROJECT, END]
      if (!done.includes('click')) return TREE
      return countOf(done, 'click') === 1 ? moved : [PROJECT, START]
    })
    expect(await use(screen, { asksDefinition: false })).toMatchObject({ isComplete: true })
    expect(screen.done.filter(({ name }) => name === 'click').map(({ y }) => y)).toEqual([40, 60])
  })

  it('keeps what was reached when a later step never comes', async () => {
    const screen = fakeEditor((time) => (time < 1300 ? [] : TREE))
    expect(await use(screen)).toMatchObject({ window: 300, files: null, understood: null, isComplete: false })
    expect(await use(fakeEditor(() => []))).toMatchObject({ window: null, files: null, understood: null, isComplete: false })
  })

  it('does not take the dialog that opens the folder for the project', async () => {
    const screen = fakeEditor((time) => (time < 1500 ? [PROJECT, 'Cancel Open'] : [PROJECT]))
    expect((await use(screen)).window).toBe(500)
  })

  it('times the map of Carbonide without touching anything', async () => {
    const screen = fakeEditor((time) => (time < 1100 ? [] : time < 1600 ? [PROJECT, 'Loading map'] : [PROJECT, 'Flow Files 40%']))
    const times = await measureMap(screen, { from: 1000, project: PROJECT, limitMs: 5000, now: screen.now })
    expect(times).toMatchObject({ window: 100, files: null, understood: 600, isComplete: true })
    expect(screen.done).toEqual([])
  })
})

it('ignores pictures from before the start', async () => {
  const screen = fakeEditor(() => [PROJECT])
  const step = await until(screen, (look) => look.lines.length > 0, { from: 1200, limitMs: 5000, now: screen.now })
  expect(step).toMatchObject({ at: 1200, error: 0 })
})

it('finds texts also when the screen was read a bit wrong', () => {
  const look = { lines: [line('opentest-smaII'), line(`x = ${MARKS.call}() // ${MARKS.end.replace('l', '1')}`)] }
  expect(wordWith(look, 'opentest-small')).toMatchObject({ x: 0 })
  expect(wordWith(look, MARKS.call, MARKS.end)).toMatchObject({ x: 20 })
  expect(wordWith(look, MARKS.file)).toBeNull()
})

it('opens a folder with the dialog, and starts the clock at the last key', async () => {
  const screen = fakeEditor(() => [])
  let time = 0
  const sleep = async (ms) => {
    time += ms
  }
  const from = await openFolder(screen, '/projects/one', { sleep, now: () => time })
  expect(from).toBe(time)
  expect(screen.done.map(({ code, text }) => text ?? code)).toEqual([31, 5, '/projects/one', 36, 36])
})
