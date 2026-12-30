import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { DataGallery } from './DataGallery'
import { Tree, type TreeNode } from './Tree'
import { TreeItem } from './TreeItem'

const NODES: TreeNode[] = [
  {
    id: 'src',
    label: 'src',
    kind: 'folder',
    children: [
      {
        id: 'components',
        label: 'components',
        kind: 'folder',
        children: [{ id: 'tree', label: 'Tree.tsx', kind: 'file' }]
      },
      { id: 'locked', label: 'locked.ts', kind: 'file', disabled: true },
      { id: 'main', label: 'main.ts', kind: 'file' }
    ]
  },
  { id: 'readme', label: 'README.md', kind: 'file' }
]

describe('TreeItem', () => {
  it('renders folder and file glyphs with the locked row classes', () => {
    const { rerender } = render(<TreeItem label="src" />)

    const folder = screen.getByRole('button', { name: 'src' })
    expect(folder).toHaveClass('ui-tree-item', 'ui-tree-item--folder')
    expect(folder.querySelector('.ui-tree-item__caret svg')).toBeTruthy()
    expect(folder.querySelector('.ui-tree-item__icon svg')).toHaveAttribute('width', '16')

    rerender(<TreeItem label="src" expanded selected />)
    expect(screen.getByRole('button', { name: 'src' })).toHaveClass(
      'ui-tree-item--expanded',
      'ui-tree-item--selected'
    )

    rerender(<TreeItem label="main.ts" kind="file" selected />)
    const file = screen.getByRole('button', { name: 'main.ts' })
    expect(file).toHaveClass('ui-tree-item--file', 'ui-tree-item--selected')
    expect(file.querySelector('.ui-tree-item__caret--spacer')).toBeTruthy()
    expect(file.querySelector('.ui-tree-item__caret svg')).toBeNull()
  })

  it('honors hovered styling without selecting', () => {
    render(<TreeItem label="src" hovered />)
    expect(screen.getByRole('button', { name: 'src' })).toHaveClass('ui-tree-item--hovered')
    expect(screen.getByRole('button', { name: 'src' })).not.toHaveClass('ui-tree-item--selected')
  })
})

describe('Tree', () => {
  it('renders the nested specimen and hides collapsed children', () => {
    render(
      <Tree
        nodes={NODES}
        defaultExpandedIds={['src']}
        defaultSelectedId="main"
        label="Workspace"
      />
    )

    expect(screen.getByRole('tree', { name: 'Workspace' })).toBeInTheDocument()
    expect(screen.getByRole('treeitem', { name: 'src' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('treeitem', { name: 'components' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(screen.getByRole('treeitem', { name: 'main.ts' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('treeitem', { name: 'Tree.tsx' })).not.toBeInTheDocument()
    expect(screen.getByRole('treeitem', { name: 'README.md' })).toBeInTheDocument()
  })

  it('indents nested rows by 16px per level', () => {
    const { container } = render(
      <Tree nodes={NODES} defaultExpandedIds={['src', 'components']} />
    )

    const indents = [...container.querySelectorAll('.ui-tree__indent')].map(
      (node) => (node as HTMLElement).style.width
    )
    expect(indents).toEqual(['16px', '32px', '16px', '16px'])
  })

  it('selects a row and toggles a folder on click', async () => {
    const user = userEvent.setup()
    const onSelectedChange = vi.fn()
    const onExpandedChange = vi.fn()
    render(
      <Tree
        nodes={NODES}
        onSelectedChange={onSelectedChange}
        onExpandedChange={onExpandedChange}
      />
    )

    await user.click(screen.getByRole('treeitem', { name: 'src' }))
    expect(onSelectedChange).toHaveBeenCalledWith('src')
    expect(onExpandedChange).toHaveBeenCalledWith(['src'])
    expect(screen.getByRole('treeitem', { name: 'main.ts' })).toBeInTheDocument()

    await user.click(screen.getByRole('treeitem', { name: 'main.ts' }))
    expect(onSelectedChange).toHaveBeenCalledWith('main')
    expect(screen.getByRole('treeitem', { name: 'main.ts' })).toHaveAttribute('aria-selected', 'true')

    await user.click(screen.getByRole('treeitem', { name: 'src' }))
    expect(onExpandedChange).toHaveBeenLastCalledWith([])
    expect(screen.queryByRole('treeitem', { name: 'main.ts' })).not.toBeInTheDocument()
  })

  it('keeps controlled selection and expansion in the parent', async () => {
    const user = userEvent.setup()
    const onSelectedChange = vi.fn()
    const onExpandedChange = vi.fn()
    render(
      <Tree
        nodes={NODES}
        selectedId="readme"
        expandedIds={[]}
        onSelectedChange={onSelectedChange}
        onExpandedChange={onExpandedChange}
      />
    )

    expect(screen.queryByRole('treeitem', { name: 'src' })).toHaveAttribute('aria-expanded', 'false')
    await user.click(screen.getByRole('treeitem', { name: 'src' }))
    expect(onSelectedChange).toHaveBeenCalledWith('src')
    expect(onExpandedChange).toHaveBeenCalledWith(['src'])
    expect(screen.queryByRole('treeitem', { name: 'main.ts' })).not.toBeInTheDocument()
    expect(screen.getByRole('treeitem', { name: 'README.md' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
  })

  it('moves through visible rows with the keyboard and skips disabled files', async () => {
    const user = userEvent.setup()
    render(<Tree nodes={NODES} defaultExpandedIds={['src']} defaultSelectedId="src" />)

    const src = screen.getByRole('treeitem', { name: 'src' })
    src.focus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('treeitem', { name: 'components' })).toHaveAttribute(
      'aria-selected',
      'true'
    )

    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('treeitem', { name: 'main.ts' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('treeitem', { name: 'locked.ts' })).toBeDisabled()

    await user.keyboard('{End}')
    expect(screen.getByRole('treeitem', { name: 'README.md' })).toHaveAttribute(
      'aria-selected',
      'true'
    )

    await user.keyboard('{Home}')
    expect(screen.getByRole('treeitem', { name: 'src' })).toHaveAttribute('aria-selected', 'true')
  })

  it('expands, enters, and collapses folders with arrow keys', async () => {
    const user = userEvent.setup()
    render(<Tree nodes={NODES} defaultSelectedId="src" />)

    screen.getByRole('treeitem', { name: 'src' }).focus()
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('treeitem', { name: 'src' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('treeitem', { name: 'components' })).toBeInTheDocument()

    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('treeitem', { name: 'components' })).toHaveAttribute(
      'aria-selected',
      'true'
    )

    await user.keyboard('{ArrowLeft}')
    expect(screen.getByRole('treeitem', { name: 'src' })).toHaveAttribute('aria-selected', 'true')

    await user.keyboard('{ArrowLeft}')
    expect(screen.getByRole('treeitem', { name: 'src' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('treeitem', { name: 'components' })).not.toBeInTheDocument()
  })

  it('does not expand or select a disabled row', async () => {
    const user = userEvent.setup()
    const onSelectedChange = vi.fn()
    render(
      <Tree
        nodes={NODES}
        defaultExpandedIds={['src']}
        defaultSelectedId="main"
        onSelectedChange={onSelectedChange}
      />
    )

    await user.click(screen.getByRole('treeitem', { name: 'locked.ts' }))
    expect(onSelectedChange).not.toHaveBeenCalled()
    expect(screen.getByRole('treeitem', { name: 'main.ts' })).toHaveAttribute('aria-selected', 'true')
  })

  it('selects with Enter and Space', async () => {
    const user = userEvent.setup()
    render(<Tree nodes={NODES} defaultSelectedId="readme" />)

    screen.getByRole('treeitem', { name: 'README.md' }).focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('treeitem', { name: 'README.md' })).toHaveAttribute(
      'aria-selected',
      'true'
    )

    await user.keyboard(' ')
    expect(screen.getByRole('treeitem', { name: 'README.md' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
  })

  it('moves the focus to the nearest row when its row goes away, and only then', () => {
    const files = (...ids: string[]): TreeNode[] => ids.map((id) => ({ id, label: id }))
    const { rerender } = render(<Tree nodes={files('a', 'b', 'c')} />)
    act(() => screen.getByRole('treeitem', { name: 'b' }).focus())
    rerender(<Tree nodes={files('a', 'c')} />)
    expect(screen.getByRole('treeitem', { name: 'c' })).toHaveFocus()
    rerender(<Tree nodes={files('a')} />)
    expect(screen.getByRole('treeitem', { name: 'a' })).toHaveFocus()

    act(() => screen.getByRole('treeitem', { name: 'a' }).blur())
    rerender(<Tree nodes={files('d')} />)
    expect(document.body).toHaveFocus()
  })

  it('renders an empty tree without rows', () => {
    render(<Tree nodes={[]} label="Empty" />)
    expect(screen.getByRole('tree', { name: 'Empty' })).toBeEmptyDOMElement()
  })
})

describe('DataGallery', () => {
  it('renders the F5 specimen set and selects a nested file', async () => {
    const user = userEvent.setup()
    render(<DataGallery />)

    expect(screen.getByRole('heading', { name: 'A4.F5 — Data display' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'A4.F5 — Data display' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'src' }).length).toBeGreaterThan(1)
    expect(screen.getByRole('tree', { name: 'carbon-ui files' })).toBeInTheDocument()
    expect(screen.getByRole('treeitem', { name: 'Tree.tsx' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('selected = tree-tsx')).toBeInTheDocument()

    await user.click(screen.getByRole('treeitem', { name: 'ListItem.tsx' }))
    expect(screen.getByText('selected = list-item-tsx')).toBeInTheDocument()

    await user.click(screen.getByRole('treeitem', { name: 'hooks' }))
    expect(screen.getByRole('treeitem', { name: 'hooks' })).toHaveAttribute('aria-expanded', 'true')
  })
})
