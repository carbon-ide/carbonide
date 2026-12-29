/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openHeight } from './MapCards'

describe('the height of an open card', () => {
  // The border, head, brief and foot of the card, and the space around the rows, as in styles.css.
  const roomForRows = (height: number): number => height - 2 - 34 - 27 - 47 - 12

  it('has room for every row of a short diff, also above a scrollbar for wide lines', () => {
    for (const rows of [2, 5, 12]) {
      expect(roomForRows(openHeight(rows, false, false))).toBeGreaterThanOrEqual(rows * 24 + 15)
    }
    expect(roomForRows(openHeight(5, false, true))).toBeGreaterThanOrEqual(6 * 24 + 15)
  })

  it('counts the brief together with the space above its text', () => {
    const style = document.createElement('style')
    // The tests run from the root of the repository.
    style.textContent = readFileSync(join(process.cwd(), 'src/renderer/src/styles.css'), 'utf8').replace(/@import[^;]*;/, '')
    document.head.append(style)
    document.body.innerHTML = '<article class="map-card map-card--open"><div class="map-card__brief"></div></article>'
    const { boxSizing, height } = getComputedStyle(document.querySelector('.map-card__brief')!)
    style.remove()
    document.body.innerHTML = ''
    expect([boxSizing, height]).toEqual(['border-box', '27px'])
  })

  it('stops growing at the limit, so a longer diff scrolls', () => {
    expect(openHeight(13, false, false)).toBe(openHeight(12, false, false))
    expect(openHeight(400, true, true)).toBe(openHeight(12, false, false))
  })
})
