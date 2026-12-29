import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { Button } from './Button'
import { CommandPalette, type CommandItem } from './CommandPalette'
import { Dialog } from './Dialog'
import { Field } from './Field'
import { Kbd } from './Kbd'
import { OverlaysGallery } from './OverlaysGallery'
import { Tooltip } from './Tooltip'

const COMMANDS: CommandItem[] = [
  { id: 'match-route', title: 'Match route', subtitle: 'Match route', shortcut: '↵', group: 'Nodes' },
  { id: 'map-fields', title: 'Map fields', subtitle: 'Map fields', shortcut: '⌘M', group: 'Nodes' },
  { id: 'merge', title: 'Merge', subtitle: 'Merge', shortcut: '⌘⇧M', group: 'Nodes' }
]

describe('Tooltip', () => {
  it('renders a single-line specimen bubble', () => {
    render(<Tooltip content="Open in graph" />)

    const tip = screen.getByRole('tooltip')
    expect(tip).toHaveTextContent('Open in graph')
    expect(tip).toHaveClass('ui-tooltip__bubble')
    expect(tip.parentElement).toHaveClass('ui-tooltip--single', 'ui-tooltip--specimen')
  })

  it('renders multi-line content at the locked width class', () => {
    render(
      <Tooltip
        lines="multi"
        content={
          <>
            <p>Presence follows this file.</p>
            <p>Click to focus the peer.</p>
          </>
        }
      />
    )

    const tip = screen.getByRole('tooltip')
    expect(tip).toHaveClass('ui-tooltip__bubble--multi')
    expect(tip).toHaveTextContent('Presence follows this file.')
    expect(tip).toHaveTextContent('Click to focus the peer.')
  })

  it('shows on hover and focus, then hides when the pointer leaves', async () => {
    const user = userEvent.setup()
    render(
      <Tooltip content="Open in graph">
        <Button kind="secondary">Hover for tip</Button>
      </Tooltip>
    )

    const trigger = screen.getByRole('button', { name: 'Hover for tip' })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    await user.hover(trigger)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Open in graph')
    expect(trigger).toHaveAttribute('aria-describedby', screen.getByRole('tooltip').id)

    await user.unhover(trigger)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    await user.tab()
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
  })

  it('stays hidden when open is false', () => {
    render(
      <Tooltip content="Open in graph" open={false}>
        <Button kind="secondary">Hover for tip</Button>
      </Tooltip>
    )

    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })
})

describe('Dialog', () => {
  it('renders nothing while closed', () => {
    render(<Dialog open={false} title="Delete this node?" />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('confirms a danger action and cancels from the secondary button', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const onOpenChange = vi.fn()
    const { rerender } = render(
      <Dialog
        open
        inline
        kind="confirm"
        title="Delete this node?"
        description="This removes the node from the graph. Connected edges will be cleared."
        onConfirm={onConfirm}
        onCancel={onCancel}
        onOpenChange={onOpenChange}
      />
    )

    const dialog = screen.getByRole('dialog', { name: 'Delete this node?' })
    expect(dialog).toHaveAccessibleDescription(
      'This removes the node from the graph. Connected edges will be cleared.'
    )
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveClass('ui-button--danger')

    await user.click(screen.getByRole('button', { name: 'Delete' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledWith(false)

    rerender(
      <Dialog
        open
        inline
        kind="confirm"
        title="Delete this node?"
        onConfirm={onConfirm}
        onCancel={onCancel}
        onOpenChange={onOpenChange}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('saves a form dialog with a Field', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    render(
      <Dialog open inline kind="form" title="Rename node" onConfirm={onConfirm}>
        <Field label="Name" defaultValue="auth-gateway" />
      </Dialog>
    )

    expect(screen.getByLabelText('Name')).toHaveValue('auth-gateway')
    expect(screen.getByRole('button', { name: 'Save' })).toHaveClass('ui-button--primary')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('closes a modal on Escape and backdrop click', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const { rerender } = render(
      <Dialog open title="Delete this node?" onOpenChange={onOpenChange} />
    )

    expect(screen.getByRole('dialog', { name: 'Delete this node?' })).toHaveAttribute(
      'aria-modal',
      'true'
    )
    await user.keyboard('{Escape}')
    expect(onOpenChange).toHaveBeenCalledWith(false)

    onOpenChange.mockClear()
    rerender(<Dialog open title="Delete this node?" onOpenChange={onOpenChange} />)
    fireEvent.mouseDown(document.querySelector('.ui-dialog-layer')!)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('Focus of a modal', () => {
  type Shown = 'none' | 'dialog' | 'palette'
  let show: (shown: Shown) => void

  function Overlays(): React.ReactElement {
    const [shown, setShown] = useState<Shown>('none')
    show = setShown
    return (
      <>
        <button>Opener</button>
        <CommandPalette open={shown === 'palette'} items={COMMANDS} />
        {shown === 'dialog' ? <Dialog open title="Delete this node?" /> : null}
      </>
    )
  }

  /** Without act, as in the app: act would also run the effects that React leaves for later. */
  async function focusWhenShown(shown: Shown): Promise<Element | null> {
    const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    const before = environment.IS_REACT_ACT_ENVIRONMENT
    environment.IS_REACT_ACT_ENVIRONMENT = false
    try {
      return await new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          if (document.querySelector('[aria-modal="true"]')) {
            observer.disconnect()
            resolve(document.activeElement)
          }
        })
        observer.observe(document.body, { childList: true, subtree: true })
        show(shown)
      })
    } finally {
      environment.IS_REACT_ACT_ENVIRONMENT = before
    }
  }

  it.each(['dialog', 'palette'] as const)('is inside the %s as soon as it is on the page', async (shown) => {
    render(<Overlays />)
    screen.getByRole('button', { name: 'Opener' }).focus()
    const focused = await focusWhenShown(shown)
    expect(screen.getByRole('dialog')).toContainElement(focused as HTMLElement)
  })

  it('stays in a dialog that takes the place of the palette, and then goes back to the opener', () => {
    render(<Overlays />)
    const opener = screen.getByRole('button', { name: 'Opener' })
    opener.focus()
    act(() => show('palette'))
    expect(screen.getByRole('searchbox', { name: 'Search commands' })).toHaveFocus()
    act(() => show('dialog'))
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
    act(() => show('none'))
    expect(opener).toHaveFocus()
  })
})

describe('Kbd', () => {
  it('renders a keyboard hint', () => {
    render(<Kbd>Esc</Kbd>)
    expect(screen.getByText('Esc').tagName).toBe('KBD')
    expect(screen.getByText('Esc')).toHaveClass('ui-kbd')
  })
})

describe('CommandPalette', () => {
  it('filters rows, moves with arrows, and selects with Enter', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(<CommandPalette inline items={COMMANDS} onSelect={onSelect} />)

    const palette = screen.getByRole('dialog', { name: 'Command palette' })
    const search = within(palette).getByRole('searchbox', { name: 'Search commands' })
    expect(search).toBeInTheDocument()
    expect(within(palette).getByRole('option', { name: /Match route/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(within(palette).getByText('Nodes')).toBeInTheDocument()
    expect(within(palette).getByText('Actions')).toBeInTheDocument()
    expect(within(palette).getByText('Esc')).toBeInTheDocument()

    search.focus()
    await user.keyboard('{ArrowDown}')
    expect(within(palette).getByRole('option', { name: /Map fields/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )

    await user.type(within(palette).getByRole('searchbox', { name: 'Search commands' }), 'merge')
    expect(within(palette).getByRole('option', { name: /Merge/ })).toBeInTheDocument()
    expect(within(palette).queryByRole('option', { name: /Match route/ })).not.toBeInTheDocument()

    await user.keyboard('{Enter}')
    expect(onSelect).toHaveBeenCalledWith('merge')

    await user.clear(search)
    expect(within(palette).getByRole('option', { name: /Match route/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )
  })

  it('shows an empty state and ignores Enter when nothing matches', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(<CommandPalette inline items={COMMANDS} onSelect={onSelect} />)

    const search = screen.getByRole('searchbox', { name: 'Search commands' })
    await user.type(search, 'zzzz')
    expect(screen.getByText('No commands')).toBeInTheDocument()
    search.focus()
    await user.keyboard('{Enter}')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('selects a row on click and closes a modal on Escape', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onOpenChange = vi.fn()
    const { unmount } = render(
      <CommandPalette open items={COMMANDS} onSelect={onSelect} onOpenChange={onOpenChange} />
    )

    await user.click(screen.getByRole('option', { name: /Map fields/ }))
    expect(onSelect).toHaveBeenCalledWith('map-fields')
    expect(onOpenChange).toHaveBeenCalledWith(false)
    unmount()

    onOpenChange.mockClear()
    render(
      <CommandPalette open items={COMMANDS} onSelect={onSelect} onOpenChange={onOpenChange} />
    )
    screen.getByRole('searchbox', { name: 'Search commands' }).focus()
    await user.keyboard('{Escape}')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('renders nothing while closed', () => {
    render(<CommandPalette open={false} items={COMMANDS} />)
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument()
  })
})

describe('OverlaysGallery', () => {
  it('renders the F4 specimen set and handles overlay interactions', async () => {
    const user = userEvent.setup()
    render(<OverlaysGallery />)

    expect(screen.getByRole('heading', { name: 'A4.F4 — Overlays' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'A4.F4 — Overlays' })).toBeInTheDocument()
    expect(screen.getByText('Open in graph')).toBeInTheDocument()
    expect(screen.getByText('Presence follows this file.')).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Delete this node?' })).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Rename node' })).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument()

    await user.hover(screen.getByRole('button', { name: 'Hover for tip' }))
    expect(screen.getAllByRole('tooltip', { name: 'Open in graph' }).length).toBeGreaterThan(1)

    await user.click(screen.getAllByRole('button', { name: 'Delete' })[0]!)
    expect(screen.getByText('dialog = deleted')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Open confirm' }))
    const modal = screen
      .getAllByRole('dialog', { name: 'Delete this node?' })
      .find((node) => node.getAttribute('aria-modal') === 'true')
    expect(modal).toBeTruthy()
    await user.click(within(modal!).getByRole('button', { name: 'Cancel' }))
    expect(
      screen
        .getAllByRole('dialog', { name: 'Delete this node?' })
        .some((node) => node.getAttribute('aria-modal') === 'true')
    ).toBe(false)

    await user.click(screen.getByRole('option', { name: /Run graph/ }))
    expect(screen.getByText('command = run-graph')).toBeInTheDocument()
  })
})
