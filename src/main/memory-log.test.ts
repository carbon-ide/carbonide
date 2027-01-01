import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  carbonideMemory,
  createMemoryLog,
  KEPT_LINES,
  MEASURE_EVERY_MS,
  MEASURES_PER_LINE,
  type ProcessMemory
} from './memory-log'

const LINE_MS = MEASURE_EVERY_MS * MEASURES_PER_LINE

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

function setup(write?: (line: string) => void) {
  const lines: string[] = []
  const memory: { now: ProcessMemory[] } = { now: [] }
  const measure = vi.fn(() => memory.now)
  const log = createMemoryLog(write ?? ((line) => lines.push(line)), measure)
  const set = (window: number | null, host: number | null, other: number | null): void => {
    memory.now = [
      { kind: 'window', mb: window },
      { kind: 'background process', mb: host },
      { kind: 'other', mb: other }
    ]
  }
  /** Measures `times` times. */
  const pass = (times = 1): void => void vi.advanceTimersByTime(times * MEASURE_EVERY_MS)
  /** Opens a map. Later measurements are compared with the memory that is set now. */
  const loadMap = (): void => {
    log.mapOpening()
    log.mapLoaded()
    pass(2)
  }
  log.start()
  return { lines, memory, measure, log, set, pass, loadMap }
}

describe('the regular line', () => {
  it('comes every 5 minutes, and compares with the memory after the map was loaded', () => {
    const { lines, set, pass, loadMap } = setup()
    expect(LINE_MS).toBe(5 * 60_000)
    set(300, 240, 57)
    loadMap()
    set(310.2, 239.8, 62)
    pass(MEASURES_PER_LINE - 3)
    expect(lines).toEqual([])
    pass()
    const line = '[memory] 612 MB: window 310, background process 240, other 62. 15 MB more than after the map was loaded'
    expect(lines).toEqual([line])
    pass(MEASURES_PER_LINE)
    expect(lines).toEqual([line, line])
  })

  it('compares with nothing before a map is loaded, and while another one is opened', () => {
    const { lines, log, set, pass, loadMap } = setup()
    set(1000, 200, 34)
    pass(MEASURES_PER_LINE)
    loadMap()
    log.mapOpening()
    pass(MEASURES_PER_LINE)
    const line = '[memory] 1,234 MB: window 1,000, background process 200, other 34'
    expect(lines).toEqual([line, line])
  })

  it('says when the memory is lower or the same', () => {
    const { lines, memory, set, pass, loadMap } = setup()
    set(300, 200, 50)
    loadMap()
    pass(MEASURES_PER_LINE - 2)
    // The window is closed, which is not a missing number.
    memory.now = memory.now.filter(({ kind }) => kind !== 'window')
    pass(MEASURES_PER_LINE)
    expect(lines).toEqual([
      '[memory] 550 MB: window 300, background process 200, other 50. As much as after the map was loaded',
      '[memory] 250 MB: background process 200, other 50. 300 MB less than after the map was loaded'
    ])
  })

  it('keeps the comparison when the map is read again after a change', () => {
    const { lines, log, set, pass, loadMap } = setup()
    set(300, 200, 50)
    loadMap()
    set(400, 200, 50)
    log.mapLoaded()
    pass(MEASURES_PER_LINE)
    expect(lines).toEqual([expect.stringContaining('100 MB more than')])
  })

  it('comes with the next measurement when the one that it was due with has no number', () => {
    const { lines, set, pass } = setup()
    set(300, 200, 50)
    pass(MEASURES_PER_LINE - 1)
    set(null, null, null)
    pass()
    expect(lines).toEqual([])
    set(300, 200, 50)
    pass()
    expect(lines).toHaveLength(1)
    pass(MEASURES_PER_LINE - 1)
    expect(lines).toHaveLength(1)
    pass()
    expect(lines).toHaveLength(2)
  })

  it('measures once in 10 seconds, also when it is started twice, and not after the stop', () => {
    const { measure, log } = setup()
    log.start()
    vi.advanceTimersByTime(60_000)
    expect(measure).toHaveBeenCalledTimes(6)
    log.stop()
    vi.advanceTimersByTime(60_000)
    expect(measure).toHaveBeenCalledTimes(6)
  })
})

describe('the warning at 2 GB', () => {
  const warning = '[memory] Warning: Carbonide uses more than 2 GB of memory. '

  it('comes at once, also without a map', () => {
    const { lines, set, pass } = setup()
    set(1000, 1000, 47)
    pass()
    expect(lines).toEqual([])
    set(1000, 1000, 48)
    pass()
    expect(lines).toEqual([`${warning}2,048 MB: window 1,000, background process 1,000, other 48`])
  })

  it('comes again only after the memory went down or doubled once more', () => {
    const { lines, set, pass } = setup()
    set(0, 2100, 0)
    pass(5)
    // Around the limit it does not count as down.
    set(0, 2000, 0)
    pass()
    set(0, 2100, 0)
    pass()
    expect(lines).toHaveLength(1)
    set(0, 4199, 0)
    pass()
    expect(lines).toHaveLength(1)
    set(0, 4200, 0)
    pass(3)
    expect(lines).toHaveLength(2)
    set(0, 1000, 0)
    pass()
    set(0, 2100, 0)
    pass(3)
    expect(lines).toHaveLength(3)
    expect(lines.every((line) => line.startsWith(warning))).toBe(true)
  })
})

describe('the warning about growth', () => {
  const warning = '[memory] Warning: Carbonide uses at least twice as much memory as after the map was loaded. '

  it.each([
    ['twice as much is less than 500 MB more', 300, 799, 800],
    ['500 MB more is less than twice as much', 700, 1399, 1400]
  ])('needs both when %s', (_name, loaded, below, at) => {
    const { lines, set, pass, loadMap } = setup()
    set(0, loaded, 0)
    loadMap()
    set(0, below, 0)
    pass()
    expect(lines).toEqual([])
    set(0, at, 0)
    pass()
    expect(lines).toEqual([expect.stringContaining(`${warning}${at.toLocaleString('en-US')} MB: `)])
    expect(lines[0]).toMatch(new RegExp(`\\. ${at - loaded} MB more than after the map was loaded$`))
  })

  it('is not repeated until the memory went down or doubled once more', () => {
    const { lines, set, pass, loadMap } = setup()
    set(0, 300, 0)
    loadMap()
    set(0, 800, 0)
    pass(5)
    set(0, 1500, 0)
    pass()
    expect(lines).toHaveLength(1)
    set(0, 1600, 0)
    pass(2)
    expect(lines).toHaveLength(2)
    set(0, 400, 0)
    pass()
    set(0, 900, 0)
    pass(2)
    expect(lines).toHaveLength(3)
    expect(lines.every((line) => line.startsWith(warning))).toBe(true)
  })

  it('starts again with the next map', () => {
    const { lines, set, pass, loadMap } = setup()
    set(0, 300, 0)
    loadMap()
    set(0, 800, 0)
    pass()
    loadMap()
    expect(lines).toHaveLength(1)
    set(0, 1599, 0)
    pass()
    expect(lines).toHaveLength(1)
    set(0, 1600, 0)
    pass()
    expect(lines).toHaveLength(2)
  })
})

describe('a missing number', () => {
  it('is left out, and does not look like a change', () => {
    const { lines, set, pass, loadMap } = setup()
    set(300, 900, 50)
    loadMap()
    set(310, null, 50)
    pass(MEASURES_PER_LINE - 2)
    expect(lines).toEqual(['[memory] 360 MB: window 310, other 50. 10 MB more than after the map was loaded'])
  })

  it('gives no warning when it comes back', () => {
    const { lines, set, pass, loadMap } = setup()
    set(300, null, 50)
    loadMap()
    set(300, 900, 50)
    pass()
    expect(lines).toEqual([])
  })

  it('does not count as less memory, so no warning is repeated when it comes back', () => {
    const { lines, set, pass, loadMap } = setup()
    set(300, 900, 50)
    loadMap()
    set(300, 2500, 50)
    pass()
    // One for 2 GB and one for the growth.
    expect(lines).toHaveLength(2)
    set(300, null, 50)
    pass()
    set(300, 2500, 50)
    pass()
    expect(lines).toHaveLength(2)
    // The memory really went down.
    set(300, 900, 50)
    pass()
    set(300, 2500, 50)
    pass()
    expect(lines).toHaveLength(4)
  })

  it('does not stop a later warning when it was missing at the one before too', () => {
    const { lines, set, pass } = setup()
    set(2100, 0, null)
    pass()
    set(1000, 0, null)
    pass()
    set(2100, 0, null)
    pass()
    expect(lines).toHaveLength(2)
  })

  it('gives no line when there is no number at all, or measuring fails', () => {
    const { lines, measure, set, pass } = setup()
    set(null, null, null)
    pass(MEASURES_PER_LINE)
    measure.mockImplementation(() => {
      throw new Error('no metrics')
    })
    expect(() => pass(MEASURES_PER_LINE)).not.toThrow()
    expect(lines).toEqual([])
  })
})

describe('the last lines', () => {
  it('are the newest 12, also when the terminal is gone', () => {
    const { log, set, pass } = setup(() => {
      throw new Error('write EPIPE')
    })
    for (let line = 1; line <= KEPT_LINES + 2; line += 1) {
      set(line, 0, 0)
      pass(MEASURES_PER_LINE)
    }
    expect(KEPT_LINES).toBe(12)
    expect(log.lastLines()).toHaveLength(12)
    expect(log.lastLines()[0]).toContain('[memory] 3 MB: ')
    expect(log.lastLines().at(-1)).toContain('[memory] 14 MB: ')
  })
})

describe('carbonideMemory', () => {
  const metric = (pid: number, type: 'Browser' | 'Tab' | 'GPU' | 'Utility', mb: number) => ({
    pid,
    type,
    memory: { workingSetSize: mb * 1024, peakWorkingSetSize: 0 }
  })
  const none = (): null => null

  it('tells the window, the background process and the rest apart', () => {
    const metrics = [metric(1, 'Browser', 90), metric(2, 'GPU', 80), metric(3, 'Tab', 300), metric(4, 'Utility', 240), metric(5, 'Utility', 40)]
    expect(carbonideMemory(metrics, 4, none)).toEqual([
      { kind: 'other', mb: 90 },
      { kind: 'other', mb: 80 },
      { kind: 'window', mb: 300 },
      { kind: 'background process', mb: 240 },
      { kind: 'other', mb: 40 }
    ])
  })

  it('has no number where Electron and the system give none, and never 0', () => {
    const metrics = [metric(1, 'Browser', 0), { pid: 3, type: 'Tab' as const }]
    expect(carbonideMemory(metrics, undefined, none)).toEqual([
      { kind: 'other', mb: null },
      { kind: 'window', mb: null }
    ])
  })

  it('asks the system for what Electron leaves out, also for the background process', () => {
    const read = vi.fn((pid: number) => pid * 1024)
    expect(carbonideMemory([metric(1, 'Browser', 90), metric(3, 'Tab', 0)], 4, read)).toEqual([
      { kind: 'other', mb: 90 },
      { kind: 'window', mb: 3 },
      { kind: 'background process', mb: 4 }
    ])
    expect(read.mock.calls).toEqual([[3], [4]])
  })

  it.runIf(process.platform === 'linux')('reads the memory of a process on Linux', () => {
    const [own, gone] = carbonideMemory([metric(process.pid, 'Browser', 0), metric(2 ** 30, 'Tab', 0)], undefined)
    expect(own?.mb).toBeGreaterThan(10)
    expect(gone?.mb).toBeNull()
  })
})
