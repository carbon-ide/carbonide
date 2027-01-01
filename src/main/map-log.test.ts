import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { createMapLog } from './map-log'

function setup() {
  const lines: string[] = []
  const clock = { now: 0 }
  const output = new PassThrough()
  const log = createMapLog((line) => lines.push(line), () => clock.now)
  log.follow(output)
  return { lines, clock, output, log }
}

describe('createMapLog', () => {
  it('passes on whole lines about the map, and nothing else', () => {
    const { lines, output } = setup()
    output.write('[map] Opening sh')
    output.write('op\nsecret of an agent\n[map] Listed')
    expect(lines).toEqual(['[map] Opening shop'])
    output.write(' the files\n')
    expect(lines).toEqual(['[map] Opening shop', '[map] Listed the files'])
  })

  it('keeps a character that arrives in two parts', () => {
    const { lines, output } = setup()
    const bytes = Buffer.from('[map] Opening café\n')
    const middle = bytes.indexOf(0xc3) + 1
    output.write(bytes.subarray(0, middle))
    output.write(bytes.subarray(middle))
    expect(lines).toEqual(['[map] Opening café'])
  })

  it('says once how long the window needed for the first map', () => {
    const { lines, clock, output, log } = setup()
    log.drawn('/shop')
    output.write('[map] Opening shop\n')
    log.sent('/shop')
    clock.now = 1240
    log.drawn('/shop')
    log.drawn('/shop')
    log.sent('/shop')
    log.drawn('/shop')
    expect(lines).toEqual(['[map] Opening shop', '[map] Shown in the window 1.2 s later'])
  })

  it('does not take the map of the project before for the one that is opening', () => {
    const { lines, clock, output, log } = setup()
    output.write('[map] Opening shop\n')
    log.sent('/shop')
    output.write('[map] Opening depot\n')
    log.drawn('/shop')
    clock.now = 1000
    log.sent('/depot')
    log.drawn('/shop')
    expect(lines).toEqual(['[map] Opening shop', '[map] Opening depot'])
    clock.now = 3000
    log.drawn('/depot')
    log.drawn('/depot')
    expect(lines).toEqual(['[map] Opening shop', '[map] Opening depot', '[map] Shown in the window 2.0 s later'])
  })

  it('says when a project is being opened', () => {
    const onOpening = vi.fn()
    const output = new PassThrough()
    createMapLog(() => undefined, undefined, onOpening).follow(output)
    output.write('[map] Read shop again in 1.0 s\n')
    expect(onOpening).not.toHaveBeenCalled()
    output.write('[map] Opening shop\n[map] Listed the files\n')
    expect(onOpening).toHaveBeenCalledTimes(1)
  })

  it('needs no output', () => {
    expect(() => createMapLog(() => undefined).follow(null)).not.toThrow()
  })
})
