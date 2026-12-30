import { useState } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PANELS, parsePanelLayout, type Panel, type PanelLayout } from '../../../shared/panels'
import { PanelEdge } from './PanelEdge'
import { MIN_CENTER, fitPanels, usePanels, type Panels } from './panels'

const BIG = { width: 1600, height: 1000 }

function resizeWindow(width: number, height: number): void {
  act(() => {
    window.innerWidth = width
    window.innerHeight = height
    window.dispatchEvent(new Event('resize'))
  })
}

afterEach(() => {
  window.innerWidth = 1024
  window.innerHeight = 768
})

/** The three edges, with the layouts of two projects saved like the window saves them. */
function setup(saved: Record<string, PanelLayout> = {}) {
  window.innerWidth = BIG.width
  window.innerHeight = BIG.height
  const save = vi.fn()
  let panels: Panels | null = null
  let layouts = saved
  function Shell({ root }: { root: string }) {
    const [all, setAll] = useState(saved)
    layouts = all
    panels = usePanels(root, all[root], (of, layout) => {
      save(of, layout)
      setAll((current) => ({ ...current, [of]: layout }))
    })
    return (
      <>
        {(['left', 'bottom', 'right'] as const).map((panel) =>
          panels!.shown[panel].open ? (
            <PanelEdge key={panel} panel={panel} label={panel} controls={panel} panels={panels!} />
          ) : null
        )}
      </>
    )
  }
  const view = render(<Shell root="/one" />)
  const edge = (panel: Panel): HTMLElement => screen.getByRole('separator', { name: panel })
  /** Holds the pointer down at `from` and moves it. The coordinate that does not count for the panel stays. */
  const pull = (panel: Panel, from: number, ...to: number[]): void => {
    const at = (value: number) => (panel === 'bottom' ? { clientX: 5, clientY: value } : { clientX: value, clientY: 5 })
    fireEvent.pointerDown(edge(panel), { button: 0, ...at(from) })
    for (const value of to) {
      fireEvent.pointerMove(edge(panel), at(value))
    }
  }
  return {
    save,
    edge,
    pull,
    drop: (panel: Panel) => fireEvent.pointerUp(edge(panel)),
    open: (root: string) => view.rerender(<Shell root={root} />),
    toggle: (panel: Panel) => act(() => panels?.toggle(panel)),
    resetSizes: () => act(() => panels?.resetSizes()),
    shown: () => panels!.shown,
    saved: () => layouts
  }
}

describe('the edges of the panels', () => {
  it.each([
    // The left panel grows to the right, the chat to the left, and the bottom panel upward.
    ['left', 232, 300, 292],
    ['right', 1248, 1112, 480],
    ['bottom', 750, 700, 264]
  ] as const)('drags the %s panel, shows the size and saves it once', (panel, from, to, size) => {
    const { pull, drop, edge, shown, save } = setup()
    pull(panel, from, (from + to) / 2, to)
    expect(shown()[panel].size).toBe(size)
    expect(edge(panel)).toHaveTextContent(`${size} px`)
    expect(save).not.toHaveBeenCalled()
    drop(panel)
    expect(edge(panel)).toHaveTextContent('')
    expect(edge(panel)).toHaveAttribute('aria-valuenow', String(size))
    expect(save).toHaveBeenCalledExactlyOnceWith('/one', { ...DEFAULT_PANELS, [panel]: { size, open: true } })
  })

  it.each([
    ['left', 232, 1000, 420, 150, 180],
    ['right', 1248, 100, 640, 1330, 280],
    ['bottom', 750, 50, 600, 850, 120]
  ] as const)('keeps the %s panel inside its limits', (panel, from, far, max, near, min) => {
    const { pull, shown } = setup()
    pull(panel, from, far)
    expect(shown()[panel].size).toBe(max)
    fireEvent.pointerMove(screen.getByRole('separator', { name: panel }), { clientX: near, clientY: near })
    expect(shown()[panel].size).toBe(min)
    expect(shown()[panel].open).toBe(true)
  })

  it('closes a panel that is dragged clearly below its limit, and brings it back at its last size', () => {
    const { pull, drop, edge, shown, toggle, save } = setup({
      '/one': { ...DEFAULT_PANELS, right: { size: 400, open: true } }
    })
    // Its width would be 230, which is only a little too small.
    pull('right', 1192, 1362)
    expect(edge('right')).toHaveTextContent('280 px')
    fireEvent.pointerMove(edge('right'), { clientX: 1400 })
    expect(edge('right')).toHaveTextContent('Close')
    // The user can still turn back.
    fireEvent.pointerMove(edge('right'), { clientX: 1262 })
    expect(edge('right')).toHaveTextContent('330 px')
    fireEvent.pointerMove(edge('right'), { clientX: 1400 })
    drop('right')
    expect(screen.queryByRole('separator', { name: 'right' })).not.toBeInTheDocument()
    expect(save).toHaveBeenLastCalledWith('/one', { ...DEFAULT_PANELS, right: { size: 400, open: false } })
    toggle('right')
    expect(shown().right).toMatchObject({ open: true, size: 400 })
  })

  it('goes back to the default size with a double-click or Enter, and a small move of the hand is no drag', async () => {
    const user = userEvent.setup()
    const { pull, drop, edge, shown, save } = setup({
      '/one': { left: { size: 300, open: true }, bottom: { size: 400, open: true }, right: { size: 500, open: true } }
    })
    pull('left', 300, 302)
    drop('left')
    expect(save).not.toHaveBeenCalled()
    await user.dblClick(edge('left'))
    await user.dblClick(edge('bottom'))
    act(() => edge('right').focus())
    await user.keyboard('{Enter}')
    expect([shown().left.size, shown().bottom.size, shown().right.size]).toEqual([224, 214, 344])
  })

  it('gives all panels their first size at once, and leaves the closed ones closed', () => {
    const { shown, save, resetSizes } = setup({
      '/one': { left: { size: 300, open: true }, bottom: { size: 400, open: false }, right: { size: 500, open: true } }
    })
    resetSizes()
    expect(save).toHaveBeenCalledExactlyOnceWith('/one', {
      ...DEFAULT_PANELS,
      bottom: { ...DEFAULT_PANELS.bottom, open: false }
    })
    expect([shown().left.size, shown().right.size]).toEqual([224, 344])
  })

  it('works with the keyboard and tells its value to a screen reader', async () => {
    const user = userEvent.setup()
    const { edge } = setup()
    const value = (panel: Panel): string | null => edge(panel).getAttribute('aria-valuenow')
    expect(edge('right')).toHaveAttribute('aria-valuemin', '280')
    expect(edge('right')).toHaveAttribute('aria-valuemax', '640')
    expect(edge('right')).toHaveAttribute('aria-valuetext', '344 pixels')
    expect(edge('right')).toHaveAttribute('aria-orientation', 'vertical')
    expect(edge('bottom')).toHaveAttribute('aria-orientation', 'horizontal')

    await user.tab()
    expect(edge('left')).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(value('left')).toBe('240')
    await user.keyboard('{ArrowLeft}{ArrowLeft}')
    expect(value('left')).toBe('208')
    await user.tab()
    await user.keyboard('{ArrowUp}')
    expect(value('bottom')).toBe('230')
    await user.keyboard('{ArrowDown}{ArrowDown}')
    expect(value('bottom')).toBe('198')
    await user.tab()
    await user.keyboard('{ArrowLeft}')
    expect(value('right')).toBe('360')
    await user.keyboard('{End}{ArrowLeft}')
    expect(value('right')).toBe('640')
    await user.keyboard('{Home}{ArrowRight}')
    expect(value('right')).toBe('280')
  })

  it('takes a drag back with Escape, which then stops nothing else', () => {
    const { pull, edge, shown, save } = setup()
    const onKey = vi.fn()
    window.addEventListener('keydown', onKey)
    pull('right', 1248, 1100)
    fireEvent.keyDown(edge('right'), { key: 'Escape' })
    window.removeEventListener('keydown', onKey)
    expect(onKey).not.toHaveBeenCalled()
    expect(shown().right.size).toBe(344)
    fireEvent.pointerMove(edge('right'), { clientX: 1000 })
    fireEvent.pointerUp(edge('right'))
    expect(shown().right.size).toBe(344)
    expect(save).not.toHaveBeenCalled()
  })

  it('remembers the sizes and the closed panels of each project', async () => {
    const user = userEvent.setup()
    const { edge, open, toggle, shown } = setup()
    act(() => edge('left').focus())
    await user.keyboard('{ArrowRight}')
    toggle('bottom')
    open('/two')
    expect(shown()).toMatchObject({ left: { size: 224 }, bottom: { open: true } })
    toggle('right')
    open('/one')
    expect(shown()).toMatchObject({ left: { size: 240 }, bottom: { open: false }, right: { open: true } })
  })

  it('ends a drag when another project opens, also when the button is still down', () => {
    const { pull, drop, edge, open, shown, save } = setup()
    pull('left', 232, 300)
    open('/two')
    expect(shown().left.size).toBe(224)
    fireEvent.pointerMove(edge('left'), { clientX: 320 })
    expect(shown().left.size).toBe(224)
    drop('left')
    open('/one')
    expect(shown().left.size).toBe(224)
    expect(save).not.toHaveBeenCalled()
    pull('left', 232, 300)
    drop('left')
    expect(save).toHaveBeenCalledExactlyOnceWith('/one', { ...DEFAULT_PANELS, left: { size: 292, open: true } })
  })
})

describe('a small window', () => {
  const center = (layout: PanelLayout, width: number, keep?: 'left' | 'right'): number => {
    const { left, right } = fitPanels(layout, { width, height: 800 }, keep)
    return width - 16 - (left.open ? left.size + 6 : 0) - (right.open ? right.size + 6 : 0)
  }
  const wide: PanelLayout = { ...DEFAULT_PANELS, left: { size: 420, open: true }, right: { size: 640, open: true } }

  it('keeps the center usable at every width that the window can have', () => {
    for (let width = 700; width <= 1600; width += 10) {
      expect(center(wide, width)).toBeGreaterThanOrEqual(MIN_CENTER.width)
      expect(center(wide, width, 'left')).toBeGreaterThanOrEqual(MIN_CENTER.width)
    }
  })

  it('takes the room from the panels first, and gives it back when the window grows', () => {
    const { shown, save } = setup({ '/one': wide })
    expect(shown()).toMatchObject({ left: { size: 420 }, right: { size: 640 } })
    resizeWindow(1200, 800)
    expect(shown()).toMatchObject({ left: { size: 180 }, right: { size: 632 } })
    resizeWindow(800, 800)
    // There is no room for both, so the sidebar gives way to the chat.
    expect(shown()).toMatchObject({ left: { open: false }, right: { open: true, size: 418 } })
    resizeWindow(1600, 1000)
    expect(shown()).toMatchObject({ left: { size: 420, open: true }, right: { size: 640, open: true } })
    expect(save).not.toHaveBeenCalled()
  })

  it.each(['Escape', 'a lost pointer'])('has both side panels as before when a drag ends with %s', (how) => {
    const { pull, edge, shown } = setup({ '/one': wide })
    resizeWindow(1200, 800)
    pull('left', 188, 198, 208)
    expect(shown().left.size).toBe(200)
    if (how === 'Escape') {
      fireEvent.keyDown(edge('left'), { key: 'Escape' })
    } else {
      fireEvent.pointerCancel(edge('left'))
    }
    expect(shown()).toMatchObject({ left: { size: 180 }, right: { size: 632 } })
  })

  it('swaps the side panels when the one without room is opened', () => {
    const { shown, toggle, saved } = setup()
    resizeWindow(800, 800)
    expect(shown()).toMatchObject({ left: { open: false }, right: { open: true } })
    toggle('left')
    expect(shown()).toMatchObject({ left: { open: true }, right: { open: false } })
    // The chat only gave way, so it is there again in a larger window.
    expect(saved()['/one']?.right.open).toBe(true)
    toggle('right')
    expect(shown()).toMatchObject({ left: { open: false }, right: { open: true } })
  })

  it('leaves the bottom panel at most 60% of the height, and less when the map needs it', () => {
    const tall: PanelLayout = { ...DEFAULT_PANELS, bottom: { size: 900, open: true } }
    expect(fitPanels(tall, BIG).bottom).toMatchObject({ size: 600, max: 600 })
    expect(fitPanels(tall, { width: 1600, height: 480 }).bottom.size).toBe(480 - 40 - 28 - 12 - MIN_CENTER.height)
    expect(fitPanels(tall, { width: 1600, height: 200 }).bottom.size).toBe(120)
  })
})

describe('saved panels', () => {
  it('are read part by part', () => {
    expect(parsePanelLayout('wide')).toBeNull()
    expect(
      parsePanelLayout({ left: { size: 9000, open: false }, bottom: { size: '3', open: 1 }, right: null })
    ).toEqual({ ...DEFAULT_PANELS, left: { size: 420, open: false } })
  })
})
