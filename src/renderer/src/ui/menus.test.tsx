import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { MenuBar } from './MenuBar'

const MENUS = [
  {
    label: 'File',
    items: [
      { id: 'open', title: 'Open project', shortcut: 'Ctrl+O', keys: 'Control+O' },
      { id: 'save', title: 'Save', disabled: true },
      { id: 'settings', title: 'Settings', separated: true }
    ]
  },
  { label: 'Edit', items: [{ id: 'paste', title: 'Paste' }] }
]

function setup() {
  const onSelect = vi.fn<(id: string) => void>()
  render(
    <>
      <MenuBar menus={MENUS} onSelect={onSelect} />
      <input aria-label="Message" />
    </>
  )
  return { onSelect, user: userEvent.setup(), field: screen.getByLabelText('Message') }
}

const menu = (name: string): HTMLElement | null => screen.queryByRole('menu', { name })

describe('MenuBar', () => {
  it('runs an item with the focus back in the field, so an Edit command reaches it', async () => {
    const { onSelect, user, field } = setup()
    onSelect.mockImplementation(() => expect(field).toHaveFocus())
    await user.click(field)
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }))
    await user.click(screen.getByRole('menuitem', { name: 'Paste' }))
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('paste')
    expect(menu('Edit')).not.toBeInTheDocument()
  })

  it('shows shortcuts, and does nothing for an item that cannot be used', async () => {
    const { onSelect, user } = setup()
    await user.click(screen.getByRole('menuitem', { name: 'File' }))
    const file = within(menu('File')!)
    expect(file.getByText('Ctrl+O')).toBeInTheDocument()
    expect(file.getByRole('menuitem', { name: 'Open project' })).toHaveAttribute('aria-keyshortcuts', 'Control+O')
    expect(file.getAllByRole('separator')).toHaveLength(1)
    await user.click(file.getByRole('menuitem', { name: 'Save' }))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('works with the arrow keys, which skip what cannot be used', async () => {
    const { onSelect, user } = setup()
    await user.tab()
    expect(screen.getByRole('menuitem', { name: 'File' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Open project' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(menu('File')).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Paste' })).toHaveFocus()
    await user.keyboard('{ArrowRight}{ArrowUp}{Enter}')
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('settings')
  })

  it('closes with Escape, which stops nothing else, with a click elsewhere, and with a second click', async () => {
    const { user, field } = setup()
    const onKey = vi.fn()
    window.addEventListener('keydown', onKey)
    await user.click(field)
    await user.click(screen.getByRole('menuitem', { name: 'File' }))
    await user.keyboard('{Escape}')
    window.removeEventListener('keydown', onKey)
    expect(onKey).not.toHaveBeenCalled()
    expect(menu('File')).not.toBeInTheDocument()
    expect(field).toHaveFocus()

    await user.click(screen.getByRole('menuitem', { name: 'File' }))
    await user.hover(screen.getByRole('menuitem', { name: 'Edit' }))
    expect(menu('Edit')).toBeInTheDocument()
    await user.click(field)
    expect(menu('Edit')).not.toBeInTheDocument()

    await user.click(screen.getByRole('menuitem', { name: 'File' }))
    await user.click(screen.getByRole('menuitem', { name: 'File' }))
    expect(menu('File')).not.toBeInTheDocument()
  })
})
