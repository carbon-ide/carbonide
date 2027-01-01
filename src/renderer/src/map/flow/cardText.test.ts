import { describe, expect, it } from 'vitest'
import { cardText, linesOf, MIN_CARD } from './cardText'

describe('the text of a card', () => {
  it('breaks between words and keeps every word', () => {
    expect(linesOf('Moves devices  to another\naccount', 14)).toEqual(['Moves devices', 'to another', 'account'])
    expect(linesOf('', 14)).toEqual([])
  })

  it('breaks an address before a slash, and a long name anywhere', () => {
    expect(linesOf('/stations/[stationId]/docks/[dockId]', 24)).toEqual(['/stations/[stationId]', '/docks/[dockId]'])
    expect(linesOf('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij'])
  })

  it('gives wide letters the room of two', () => {
    expect(linesOf('自転車の管理', 6)).toEqual(['自転車', 'の管理'])
  })

  it('leaves room for the icon beside a name', () => {
    expect(cardText('handleTournamentRegistration', null, []).name).toEqual(['handleTournamentRegistrati', 'on'])
    expect(cardText('handleTournamentRegistration', null, [], [], true).name).toEqual(['handleTournamentRegistr', 'ation'])
  })

  it('keeps each fact at the foot together', () => {
    expect(cardText('/', null, ['Server', 'route.ts', '']).foot).toEqual(['Server · route.ts'])
    expect(cardText('/', null, ['Background', 'handler.ts', '13 functions']).foot).toEqual(['Background · handler.ts', '13 functions'])
  })

  it('makes a card taller by one line of text at a time, and never less tall than its lines need', () => {
    expect(cardText('/', null, []).height).toBe(MIN_CARD.height)
    const heightOf = (count: number): number => cardText('/', Array.from({ length: count }, () => 'x'.repeat(30)).join(' '), ['page']).height
    expect(heightOf(5) - heightOf(4)).toBe(16)
    expect(heightOf(4)).toBeGreaterThan(MIN_CARD.height)
  })
})
