import { useState, type ReactElement } from 'react'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Breadcrumbs } from './Breadcrumbs'
import { Card } from './Card'
import { ChromeGallery } from './ChromeGallery'
import { IconButton } from './IconButton'
import { PlayIcon } from './icons/Icon'
import { ListItem } from './ListItem'
import { Shell } from './Shell'
import { Tabs } from './Tabs'
import { Toolbar, ToolbarSeparator } from './Toolbar'

const TAB_ITEMS = [
  { id: 'canvas', label: 'Canvas' },
  { id: 'nodes', label: 'Nodes' },
  { id: 'locked', label: 'Locked', disabled: true },
  { id: 'code', label: 'Code' }
]

describe('Tabs', () => {
  it('selects a tab and reports the change', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn()
    render(<Tabs items={TAB_ITEMS} defaultValue="canvas" onValueChange={onValueChange} />)

    expect(screen.getByRole('tab', { name: 'Canvas' })).toHaveAttribute('aria-selected', 'true')
    await user.click(screen.getByRole('tab', { name: 'Nodes' }))

    expect(onValueChange).toHaveBeenCalledWith('nodes')
    expect(screen.getByRole('tab', { name: 'Nodes' })).toHaveAttribute('aria-selected', 'true')
  })

  it('moves selection with arrows and skips disabled tabs', async () => {
    const user = userEvent.setup()
    render(<Tabs items={TAB_ITEMS} defaultValue="canvas" />)

    screen.getByRole('tab', { name: 'Canvas' }).focus()
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: 'Nodes' })).toHaveAttribute('aria-selected', 'true')

    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: 'Code' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Locked' })).toBeDisabled()
  })

  it('does not change when the selected tab is clicked again', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn()
    render(<Tabs items={TAB_ITEMS} value="canvas" onValueChange={onValueChange} />)

    await user.click(screen.getByRole('tab', { name: 'Canvas' }))
    expect(onValueChange).not.toHaveBeenCalled()
  })

  it('shows the selected panel', () => {
    render(
      <Tabs
        items={[
          { id: 'canvas', label: 'Canvas', panel: 'Canvas panel' },
          { id: 'nodes', label: 'Nodes', panel: 'Nodes panel' }
        ]}
        defaultValue="nodes"
      />
    )

    expect(screen.getByRole('tabpanel')).toHaveTextContent('Nodes panel')
  })

  it('closes a tab with its button or Delete, and leaves the focus alone when the tab stays', async () => {
    const user = userEvent.setup()
    const ask = vi.fn()
    function Closing(): ReactElement {
      const [open, setOpen] = useState(['code', 'nodes'])
      const [, render] = useState(0)
      const items = open.map((id) => ({
        id,
        label: id,
        onClose: () => (id === 'code' ? ask() : setOpen((now) => now.filter((entry) => entry !== id)))
      }))
      return (
        <>
          <Tabs items={[{ id: 'canvas', label: 'canvas' }, ...items]} value={open.at(-1)} />
          <button onClick={() => render((count) => count + 1)}>Again</button>
        </>
      )
    }
    render(<Closing />)
    expect(screen.queryByRole('button', { name: 'Close canvas' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Close code' }))
    expect(ask).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'Again' }))
    expect(screen.getByRole('button', { name: 'Again' })).toHaveFocus()

    act(() => screen.getByRole('tab', { name: 'nodes' }).focus())
    await user.keyboard('{Delete}')
    expect(screen.queryByRole('tab', { name: 'nodes' })).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'code' })).toHaveFocus()
  })
})

describe('Breadcrumbs', () => {
  it('marks the last crumb as the current page', () => {
    render(
      <Breadcrumbs
        items={[
          { label: 'Workspace' },
          { label: 'graph' },
          { label: 'main' }
        ]}
      />
    )

    expect(screen.getByText('main')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByText('Workspace')).not.toHaveAttribute('aria-current')
  })

  it('fires ancestor selection and leaves the current crumb inert', async () => {
    const user = userEvent.setup()
    const onWorkspace = vi.fn()
    render(
      <Breadcrumbs
        items={[
          { label: 'Workspace', onSelect: onWorkspace },
          { label: 'graph', onSelect: vi.fn() },
          { label: 'main' }
        ]}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Workspace' }))
    expect(onWorkspace).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'main' })).not.toBeInTheDocument()
  })
})

describe('Toolbar', () => {
  it('exposes a toolbar and fires icon actions', async () => {
    const user = userEvent.setup()
    const onPlay = vi.fn()
    render(
      <Toolbar>
        <IconButton label="Play" onClick={onPlay}>
          <PlayIcon size={16} />
        </IconButton>
        <ToolbarSeparator />
        <IconButton label="Stop">
          <PlayIcon size={16} />
        </IconButton>
      </Toolbar>
    )

    expect(screen.getByRole('toolbar', { name: 'Toolbar' })).toBeInTheDocument()
    expect(screen.getByRole('separator')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Play' }))
    expect(onPlay).toHaveBeenCalledTimes(1)
  })
})

describe('ListItem', () => {
  it('renders title, subtitle, and meta', () => {
    render(<ListItem title="main.rs" subtitle="src/bin" meta="2.1k" />)

    expect(screen.getByRole('button', { name: /main.rs/ })).toHaveClass('ui-list-item')
    expect(screen.getByText('src/bin')).toBeInTheDocument()
    expect(screen.getByText('2.1k')).toBeInTheDocument()
  })

  it('selects on click and exposes selected and hovered class hooks', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    const { rerender } = render(
      <ListItem title="main.rs" selected hovered onClick={onClick} />
    )

    const row = screen.getByRole('button', { name: 'main.rs' })
    expect(row).toHaveClass('ui-list-item--selected', 'ui-list-item--hovered')
    expect(row).toHaveAttribute('aria-pressed', 'true')

    await user.click(row)
    expect(onClick).toHaveBeenCalledTimes(1)

    rerender(<ListItem title="main.rs" />)
    expect(screen.getByRole('button', { name: 'main.rs' })).not.toHaveClass('ui-list-item--selected')
  })

  it('does not fire click when disabled', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(<ListItem title="main.rs" disabled onClick={onClick} />)

    await user.click(screen.getByRole('button', { name: 'main.rs' }))
    expect(onClick).not.toHaveBeenCalled()
  })
})

describe('Card', () => {
  it('renders a quiet card without a button role', () => {
    render(
      <Card title="Inspector">Card body content</Card>
    )

    expect(screen.getByText('Inspector')).toBeInTheDocument()
    expect(screen.getByText('Card body content')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('activates an interactive card by click and keyboard', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(
      <Card title="Inspector" meta="Updated 2h ago" interactive onClick={onClick}>
        Project · main · ready
      </Card>
    )

    const card = screen.getByRole('button', { name: /Inspector/ })
    expect(card).toHaveClass('ui-card--interactive')
    expect(screen.getByText('Updated 2h ago')).toBeInTheDocument()

    await user.click(card)
    card.focus()
    await user.keyboard('{Enter}')
    expect(onClick).toHaveBeenCalledTimes(2)
  })
})

describe('Shell', () => {
  it('renders pane labels and shared sash separators', () => {
    render(
      <Shell title="Carbonide" left="Sidebar" center="Canvas" right="Inspector" bottom="Console" />
    )

    expect(screen.getByText('Carbonide')).toBeInTheDocument()
    expect(screen.getByText('Sidebar')).toBeInTheDocument()
    expect(screen.getByText('Canvas')).toBeInTheDocument()
    expect(screen.getByText('Inspector')).toBeInTheDocument()
    expect(screen.getByText('Console')).toBeInTheDocument()

    const separators = screen.getAllByRole('separator')
    expect(separators).toHaveLength(4)
    expect(separators.filter((node) => node.getAttribute('aria-orientation') === 'vertical')).toHaveLength(
      2
    )
  })

  it('omits missing panes and their extra sashes', () => {
    render(<Shell title="Carbonide" center="Canvas" />)

    expect(screen.getByText('Canvas')).toBeInTheDocument()
    expect(screen.queryByText('Sidebar')).not.toBeInTheDocument()
    expect(screen.getAllByRole('separator')).toHaveLength(1)
  })
})

describe('ChromeGallery', () => {
  it('renders the F3 specimen set and handles chrome interactions', async () => {
    const user = userEvent.setup()
    render(<ChromeGallery />)

    expect(
      screen.getByRole('heading', { name: 'A4.F3 — Navigation & layout chrome' })
    ).toBeInTheDocument()
    expect(screen.getByRole('toolbar')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Canvas' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /main.rs/ })).toHaveLength(3)
    expect(screen.getByText('Card body content')).toBeInTheDocument()
    expect(screen.getByText('Carbonide')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Play' }))
    expect(screen.getByText('toolbar = play')).toBeInTheDocument()

    await user.click(screen.getAllByRole('tab', { name: 'Nodes' })[0]!)
    expect(screen.getByText('tab = nodes-a')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Workspace' }))
    expect(screen.getByText('crumb = Workspace')).toBeInTheDocument()

    await user.click(screen.getAllByRole('button', { name: /main.rs/ })[0]!)
    expect(screen.getByText('file = default')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Project · main · ready/ }))
    expect(screen.getByText('card opened')).toBeInTheDocument()
  })
})
