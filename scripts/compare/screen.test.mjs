import { execFileSync } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { expect, it } from 'vitest'
import { connectScreen, SOURCE } from './screen.mjs'

function connect() {
  const [input, output] = [new PassThrough({ encoding: 'utf8' }), new PassThrough()]
  return { screen: connectScreen({ input, output }), input, output, say: (message) => output.write(`${JSON.stringify(message)}\n`) }
}

it('keeps the newest picture, and answers each command', async () => {
  const { screen, input, say } = connect()
  say({ ready: true, missing: [] })
  expect(await screen.greeting).toMatchObject({ ready: true })

  const look = { at: 5, since: 4, lines: [] }
  const changed = screen.change(10_000)
  say({ look })
  await changed
  expect(screen.latest()).toEqual(look)

  const clicked = screen.command('click', { x: 1, y: 2 })
  const failed = expect(screen.command('key', { code: 1 })).rejects.toThrow('No.')
  const sent = input.read().trim().split('\n').map((text) => JSON.parse(text))
  expect(sent).toEqual([
    { do: 'click', x: 1, y: 2, id: 1 },
    { do: 'key', code: 1, id: 2 }
  ])
  say({ id: 2, error: 'No.' })
  say({ id: 1 })
  await clicked
  await failed
})

it('goes on without a new picture after a while', async () => {
  const { screen } = connect()
  await screen.change(5)
  expect(screen.latest()).toBeNull()
})

it('fails everything that waits when the program ends', async () => {
  const { screen, output } = connect()
  const waiting = expect(screen.command('watch')).rejects.toThrow('has ended')
  output.end()
  await waiting
  await expect(screen.change(5)).rejects.toThrow('has ended')
  await expect(screen.command('watch')).rejects.toThrow('has ended')
})

it.runIf(process.platform === 'darwin')(
  'has a program that macOS can build',
  () => {
    execFileSync('xcrun', ['swiftc', '-typecheck', '-swift-version', '5', SOURCE], { stdio: 'pipe' })
  },
  120_000
)
