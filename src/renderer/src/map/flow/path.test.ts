import { expect, it } from 'vitest'
import { pathFrom, pathThrough } from './path'

const line = (from: string, to: string): { id: string; from: string; to: string } => ({ id: `${from}${to}`, from, to })
const LINES = [line('a', 'b'), line('a', 'c'), line('b', 'd'), line('c', 'd'), line('d', 'e')]
const of = (id: string, lines = LINES): string[] | null => {
  const path = pathThrough(id, lines)
  return path && [[...path.nodes].sort().join(''), ...[...path.lines].sort()]
}

it('goes to both ends, without what only begins at the same place', () => {
  expect(of('b')).toEqual(['abde', 'ab', 'bd', 'de'])
  expect(of('d')).toEqual(['abcde', 'ab', 'ac', 'bd', 'cd', 'de'])
  expect(of('a')).toHaveLength(6)
})

it('goes only forward when asked for what a card leads to', () => {
  const { nodes, lines } = pathFrom('b', LINES)
  expect([[...nodes], [...lines]]).toEqual([['b', 'd', 'e'], ['bd', 'de']])
  expect([...pathFrom('e', LINES).nodes]).toEqual(['e'])
})

it('ends in a circle', () => {
  expect(of('x', [line('x', 'y'), line('y', 'x'), line('y', 'z')])).toEqual(['xyz', 'xy', 'yx', 'yz'])
})

it('is nothing for a card without lines', () => {
  expect(of('q')).toBeNull()
})
