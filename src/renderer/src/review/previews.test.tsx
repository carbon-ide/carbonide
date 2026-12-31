import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { Markdown } from './previews'

it('shows the rest of a deeply nested quote as plain text', () => {
  const { container } = render(<Markdown text={`${'>'.repeat(5000)} **deep**\n\n> > **two**`} />)
  const [deep, two] = container.firstElementChild?.children ?? []
  expect(deep?.querySelectorAll('blockquote')).toHaveLength(19)
  expect(deep?.textContent).toBe(`${'>'.repeat(4980)} **deep**`)
  expect(two?.querySelector('blockquote strong')?.textContent).toBe('two')
})
