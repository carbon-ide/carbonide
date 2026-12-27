import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import * as icons from './Icon'

const { LINE_WIDTH, THIN_LINE_WIDTH, ...components } = icons
const THIN = [
  'CloseIcon',
  'SidebarIcon',
  'BottomPanelIcon',
  'RightPanelIcon',
  'MinimizeIcon',
  'MaximizeIcon',
  'RestoreIcon'
]

describe('icons', () => {
  it.each(Object.entries(components))('draws %s with the line width of its kind', (name, Icon) => {
    const { container } = render(<Icon size={12} className="mark" />)
    const svg = container.querySelector('svg')
    expect(svg).toHaveAttribute('width', '12')
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg).toHaveClass('mark')
    const path = container.querySelector('path')
    expect(path).toHaveAttribute('stroke-width', THIN.includes(name) ? '1' : '1.2')
    // Otherwise a smaller icon would have thinner lines.
    expect(path).toHaveAttribute('vector-effect', 'non-scaling-stroke')
    expect(path).toHaveAttribute('stroke', 'currentColor')
  })

  it('has the two widths', () => {
    expect([LINE_WIDTH, THIN_LINE_WIDTH]).toEqual([1.2, 1])
  })
})
