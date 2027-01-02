import { expect, it } from 'vitest'
import { isRunning, parseMemory, parseProcesses, processesOf, untilIdle } from './processes.mjs'

const APP = '/Applications/Visual Studio Code.app'
const PROFILE = '/Users/one/Library/Caches/carbonide-compare/run'
const LIST = `
    1     0   1:02.50 /sbin/launchd
  500   400   0:03.25 ${APP}/Contents/MacOS/Code /project --user-data-dir ${PROFILE}
  501   500   0:01.00 ${APP}/Contents/Frameworks/Helper --type=renderer
  502   501   0:00.10 /usr/bin/git status
  503     1   0:00.20 /somewhere/crash_handler --database=${PROFILE}/Crashpad
  600     1 1-01:00:01 /Applications/Other.app/Contents/MacOS/Other
`

it('finds all processes of an app, also those that left it', () => {
  const all = parseProcesses(LIST)
  expect(all.map(({ cpu }) => cpu)).toEqual([62.5, 3.25, 1, 0.1, 0.2, 90_001])
  expect(processesOf(all, { pid: 500, app: APP, profile: PROFILE }).map(({ pid }) => pid)).toEqual([500, 501, 502, 503])
  expect(isRunning(APP, all)).toBe(true)
  expect(isRunning('/Applications/Zed.app', all)).toBe(false)
})

it('reads the time with a decimal comma, as macOS writes it in some languages', () => {
  expect(parseProcesses('  500   400   0:03,25 /a/b --one')).toEqual([{ pid: 500, parent: 400, cpu: 3.25, command: '/a/b --one' }])
})

it('reads the memory in each unit', () => {
  const text = 'Processes: 3 total\nPhysMem: 15G used\n\nPID    MEM\n500    1G+\n501*   512M\n502    2048K-\n503    0B\n'
  expect([...parseMemory(text)]).toEqual([
    [500, 1024],
    [501, 512],
    [502, 2],
    [503, 0]
  ])
})

it('waits until the processes do nothing for three looks', async () => {
  const of = { pid: 1, app: '/a', profile: '/p' }
  const run = async (cpu, limitMs) => {
    let looks = 0
    const list = () => {
      looks += 1
      return [{ pid: 1, parent: 0, command: '/a/b', cpu: cpu(looks) }]
    }
    return { isIdle: await untilIdle(of, { limitMs, sleep: async () => undefined, list }), looks }
  }
  // Busy until the fourth look, and then three without work.
  expect(await run((look) => Math.min(look, 4), 60_000)).toEqual({ isIdle: true, looks: 7 })
  expect(await run((look) => look, 20_000)).toEqual({ isIdle: false, looks: 11 })
})
