import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { rangeOf } from './ChatFind'
import { ReplyText, selectedSource } from './ReplyText'
import { log, setupRail } from './threads/rail.fixture'

function shown(text: string): HTMLElement {
  return render(
    <p>
      <ReplyText text={text} />
    </p>
  ).container.querySelector('p') as HTMLElement
}

describe('the text of a reply', () => {
  it('shows a formula as math, and a broken one as it was written', () => {
    expect(shown('So $x^2$.').querySelector('.katex math')).not.toBeNull()
    expect(shown('So $\\frac{$.').textContent).toBe('So $\\frac{$.')
  })

  it('takes no link or HTML from a formula', () => {
    const element = shown('$\\href{javascript:alert(1)}{x}$ $\\htmlId{root}{y}$')
    expect(element.querySelector('a, #root')).toBeNull()
  })

  it('finds text after a formula at its place in the message', () => {
    const text = 'So $x^2$ is even.'
    const range = rangeOf(shown(text), { item: 0, start: text.indexOf('even'), length: 4 })
    expect(range?.toString()).toBe('even')
    const inside = rangeOf(shown(text), { item: 0, start: text.indexOf('x^2'), length: 3 })
    expect((inside?.cloneContents().firstElementChild as HTMLElement).className).toBe('chat-math')
  })

  it('quotes the source of a selected formula', () => {
    const selection = window.getSelection() as Selection
    selection.selectAllChildren(shown('So $x^2$ is even.'))
    expect(selectedSource(selection)).toBe('So $x^2$ is even.')
  })

  it('keeps messages apart, and leaves out the buttons between them', async () => {
    const { send, emit } = await setupRail()
    const chatId = await send('Prove it')
    emit(chatId, { type: 'text', text: 'Open app/page.tsx. So $x^2$.' })
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    await send('Next step')
    const selection = window.getSelection() as Selection
    const [, reply, next] = log().querySelectorAll('p[data-item]')
    expect(log()).toHaveTextContent('Fork from here')
    selection.setBaseAndExtent(reply as Element, 0, next as Element, 1)
    expect(selectedSource(selection)).toBe('Open app/page.tsx. So $x^2$.\n\nNext step')
  })
})
