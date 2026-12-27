import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Button } from './Button'
import { Checkbox } from './Checkbox'
import { Field } from './Field'
import { FormsGallery } from './FormsGallery'
import { IconButton } from './IconButton'
import { PlusIcon } from './icons/Icon'
import { SearchField } from './SearchField'
import { Select } from './Select'
import { Toggle } from './Toggle'

describe('Button', () => {
  it('fires click for the primary action', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(<Button onClick={onClick}>Run</Button>)

    await user.click(screen.getByRole('button', { name: 'Run' }))

    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('does not fire click when disabled', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(
      <Button disabled onClick={onClick}>
        Run
      </Button>
    )

    await user.click(screen.getByRole('button', { name: 'Run' }))

    expect(onClick).not.toHaveBeenCalled()
  })

  it('exposes kind and size class hooks', () => {
    render(
      <Button kind="danger" size="small">
        Delete
      </Button>
    )

    expect(screen.getByRole('button', { name: 'Delete' })).toHaveClass(
      'ui-button--danger',
      'ui-button--small'
    )
  })
})

describe('IconButton', () => {
  it('uses the accessible label and handles click', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(
      <IconButton label="Add node" onClick={onClick}>
        <PlusIcon size={16} />
      </IconButton>
    )

    await user.click(screen.getByRole('button', { name: 'Add node' }))

    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('ignores clicks when disabled', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(
      <IconButton label="Add node" disabled onClick={onClick}>
        <PlusIcon size={16} />
      </IconButton>
    )

    await user.click(screen.getByRole('button', { name: 'Add node' }))

    expect(onClick).not.toHaveBeenCalled()
  })
})

describe('Field', () => {
  it('updates from typing and keeps the label associated', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Field label="Name" defaultValue="" onChange={onChange} />)

    const input = screen.getByLabelText('Name')
    await user.type(input, 'carbon-ui')

    expect(input).toHaveValue('carbon-ui')
    expect(onChange).toHaveBeenCalled()
  })

  it('does not accept input when disabled', async () => {
    const user = userEvent.setup()
    render(<Field label="Name" disabled defaultValue="locked" />)

    const input = screen.getByLabelText('Name')
    await user.type(input, 'x')

    expect(input).toBeDisabled()
    expect(input).toHaveValue('locked')
  })
})

describe('SearchField', () => {
  it('renders a search box with placeholder and accepts a query', async () => {
    const user = userEvent.setup()
    render(<SearchField />)

    const input = screen.getByRole('searchbox', { name: 'Search' })
    await user.type(input, 'query')

    expect(input).toHaveValue('query')
  })
})

describe('Toggle', () => {
  it('toggles checked state on click and Space', async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn()
    const { rerender } = render(
      <Toggle checked={false} onCheckedChange={onCheckedChange}>
        Enabled
      </Toggle>
    )

    const toggle = screen.getByRole('switch', { name: 'Enabled' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')

    await user.click(toggle)
    expect(onCheckedChange).toHaveBeenCalledWith(true)

    rerender(
      <Toggle checked onCheckedChange={onCheckedChange}>
        Enabled
      </Toggle>
    )
    screen.getByRole('switch', { name: 'Enabled' }).focus()
    await user.keyboard(' ')
    expect(onCheckedChange).toHaveBeenCalledWith(false)
  })

  it('does not change when disabled', async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn()
    render(
      <Toggle checked={false} disabled onCheckedChange={onCheckedChange}>
        Enabled
      </Toggle>
    )

    await user.click(screen.getByRole('switch', { name: 'Enabled' }))

    expect(onCheckedChange).not.toHaveBeenCalled()
  })
})

describe('Checkbox', () => {
  it('checks and unchecks from the label', async () => {
    const user = userEvent.setup()
    render(<Checkbox>Accept</Checkbox>)

    const box = screen.getByRole('checkbox', { name: 'Accept' })
    expect(box).not.toBeChecked()

    await user.click(screen.getByText('Accept'))
    expect(box).toBeChecked()

    await user.click(box)
    expect(box).not.toBeChecked()
  })

  it('stays unchecked when disabled', async () => {
    const user = userEvent.setup()
    render(
      <Checkbox disabled defaultChecked={false}>
        Accept
      </Checkbox>
    )

    await user.click(screen.getByRole('checkbox', { name: 'Accept' }))

    expect(screen.getByRole('checkbox', { name: 'Accept' })).not.toBeChecked()
  })
})

describe('Select', () => {
  const options = [
    { value: 'graphite', label: 'Graphite' },
    { value: 'docs', label: 'Docs' },
    { value: 'legacy', label: 'Legacy', disabled: true }
  ]

  it('opens, chooses an option, and reports the value', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn()
    render(
      <Select label="Theme" options={options} value="graphite" onValueChange={onValueChange} />
    )

    await user.click(screen.getByRole('combobox', { name: 'Theme' }))
    await user.click(screen.getByRole('option', { name: 'Docs' }))

    expect(onValueChange).toHaveBeenCalledWith('docs')
  })

  it('supports keyboard open, move, choose, and escape', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn()
    render(
      <Select label="Theme" options={options} value="graphite" onValueChange={onValueChange} />
    )

    const trigger = screen.getByRole('combobox', { name: 'Theme' })
    trigger.focus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('listbox')).toBeInTheDocument()

    await user.keyboard('{ArrowDown}{Enter}')
    expect(onValueChange).toHaveBeenCalledWith('docs')

    trigger.focus()
    await user.keyboard('{Enter}{Escape}')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('does not open when disabled', async () => {
    const user = userEvent.setup()
    render(<Select label="Theme" options={options} value="graphite" disabled />)

    await user.click(screen.getByRole('combobox', { name: 'Theme' }))

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('exposes the active option and closes when focus leaves', async () => {
    const user = userEvent.setup()
    render(
      <>
        <Select label="Theme" options={options} value="graphite" />
        <button type="button">After</button>
      </>
    )

    const trigger = screen.getByRole('combobox', { name: 'Theme' })
    await user.click(trigger)

    const list = screen.getByRole('listbox')
    expect(trigger).toHaveAttribute('aria-controls', list.id)
    expect(trigger).toHaveAttribute('aria-activedescendant', `${list.id}-0`)

    await user.hover(screen.getByRole('option', { name: 'Legacy' }))
    expect(trigger).toHaveAttribute('aria-activedescendant', `${list.id}-0`)

    await user.tab()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus()
  })

  it('keeps the active option when the list scrolls under a pointer that rests on it', async () => {
    const user = userEvent.setup()
    render(<Select label="Theme" options={options} value="graphite" />)
    const trigger = screen.getByRole('combobox', { name: 'Theme' })
    await user.click(trigger)
    const list = screen.getByRole('listbox')
    const docs = screen.getByRole('option', { name: 'Docs' })
    // After a scroll the browser reports the new option under the pointer, but no movement.
    fireEvent.mouseEnter(docs)
    expect(trigger).toHaveAttribute('aria-activedescendant', `${list.id}-0`)
    fireEvent.mouseMove(docs)
    expect(trigger).toHaveAttribute('aria-activedescendant', `${list.id}-1`)
  })

  it('does not choose an option with the second click of a double-click', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn()
    render(<Select label="Theme" options={options} value="graphite" onValueChange={onValueChange} />)
    await user.click(screen.getByRole('combobox', { name: 'Theme' }))
    const docs = screen.getByRole('option', { name: 'Docs' })
    fireEvent.click(docs, { detail: 2 })
    expect(onValueChange).not.toHaveBeenCalled()
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    fireEvent.click(docs, { detail: 1 })
    expect(onValueChange).toHaveBeenCalledWith('docs')
  })

  it('makes the option under a resting pointer active when the wheel scrolls the list, but not when the keys do', async () => {
    const user = userEvent.setup()
    render(<Select label="Theme" options={options} value="graphite" />)
    const trigger = screen.getByRole('combobox', { name: 'Theme' })
    await user.click(trigger)
    const list = screen.getByRole('listbox')
    const docs = screen.getByRole('option', { name: 'Docs' })
    fireEvent.wheel(list)
    fireEvent.mouseEnter(docs)
    expect(trigger).toHaveAttribute('aria-activedescendant', `${list.id}-1`)
    await user.keyboard('{ArrowUp}')
    fireEvent.mouseEnter(docs)
    expect(trigger).toHaveAttribute('aria-activedescendant', `${list.id}-0`)
  })

  describe('with a list that is too long to show', () => {
    const OPTION = 30
    const LIST = 60
    const PANEL = 100
    const many = Array.from({ length: 6 }, (_, index) => ({ value: `${index}`, label: `Option ${index}` }))

    // jsdom has no layout. The list shows two options at a time and starts 80px down the panel.
    function layOut(panel = PANEL): void {
      vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
        return this.matches('.ui-select__list') ? LIST : panel
      })
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        const list = this.closest('.ui-select__list')
        if (!list) {
          return { top: 0, bottom: panel } as DOMRect
        }
        const start = 80 - screen.getByTestId('panel').scrollTop
        if (this === list) {
          return { top: start, bottom: start + LIST } as DOMRect
        }
        const top = start + [...list.children].indexOf(this) * OPTION - list.scrollTop
        return { top, bottom: top + OPTION } as DOMRect
      })
    }

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('scrolls the list, but not the panel around it, to the chosen option and to those the keys reach', async () => {
      const user = userEvent.setup()
      layOut()
      render(
        <div data-testid="panel">
          <Select label="Theme" options={many} value="3" />
        </div>
      )
      screen.getByRole('combobox', { name: 'Theme' }).focus()
      await user.keyboard('{ArrowDown}')
      const list = screen.getByRole('listbox')
      expect(list.scrollTop).toBe(60)
      await user.keyboard('{ArrowDown}')
      expect(list.scrollTop).toBe(90)
      await user.keyboard('{ArrowUp}{ArrowUp}')
      expect(list.scrollTop).toBe(60)
      // The list must not move under the mouse.
      await user.hover(screen.getByRole('option', { name: 'Option 0' }))
      expect(list.scrollTop).toBe(60)
      expect(screen.getByTestId('panel').scrollTop).toBe(0)
    })

    it.each(['ui-dialog__body', 'settings-view__main'])('scrolls %s to show the whole list', async (panel) => {
      const user = userEvent.setup()
      layOut()
      render(
        <div data-testid="panel" className={panel}>
          <Select label="Theme" options={many} value="0" />
        </div>
      )
      await user.click(screen.getByRole('combobox', { name: 'Theme' }))
      // The list ends 140px down, and the body shows 100px.
      expect(screen.getByTestId('panel').scrollTop).toBe(40)
      expect(screen.getByRole('listbox').scrollTop).toBe(0)
    })

    it('keeps the active option in view in a dialog body that is shorter than the list', async () => {
      const user = userEvent.setup()
      layOut(40)
      render(
        <div data-testid="panel" className="ui-dialog__body">
          <Select label="Theme" options={many} value="0" />
        </div>
      )
      const body = screen.getByTestId('panel')
      await user.click(screen.getByRole('combobox', { name: 'Theme' }))
      expect(body.scrollTop).toBe(80)
      // Option 1 ends 140px down, and the body shows 40px.
      await user.keyboard('{ArrowDown}')
      expect(body.scrollTop).toBe(100)
      await user.keyboard('{ArrowUp}')
      expect(body.scrollTop).toBe(80)
    })

    it('brings the active option back when the dialog body was scrolled after the list opened', async () => {
      const user = userEvent.setup()
      layOut()
      render(
        <div data-testid="panel" className="ui-dialog__body">
          <Select label="Theme" options={many} value="0" />
        </div>
      )
      const body = screen.getByTestId('panel')
      await user.click(screen.getByRole('combobox', { name: 'Theme' }))
      body.scrollTop = 0
      await user.keyboard('{ArrowDown}')
      expect(body.scrollTop).toBe(40)
    })
  })

  it('does not point at a missing option when none are enabled', async () => {
    const user = userEvent.setup()
    const empty = render(<Select label="Theme" options={[]} value="" />)

    await user.click(screen.getByRole('combobox', { name: 'Theme' }))
    expect(screen.getByRole('combobox', { name: 'Theme' })).not.toHaveAttribute('aria-activedescendant')
    empty.unmount()

    render(
      <Select
        label="Theme"
        options={[{ value: 'legacy', label: 'Legacy', disabled: true }]}
        value=""
      />
    )
    await user.click(screen.getByRole('combobox', { name: 'Theme' }))
    expect(screen.getByRole('combobox', { name: 'Theme' })).not.toHaveAttribute('aria-activedescendant')
    expect(screen.getByRole('option', { name: 'Legacy' })).not.toHaveClass('ui-select__option--active')
  })
})

describe('FormsGallery', () => {
  it('renders the F1 specimen set', () => {
    render(<FormsGallery />)

    expect(screen.getByRole('heading', { name: 'A4.F1 — Forms & inputs' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: 'Search' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Enabled' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Accept' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Theme' })).toBeInTheDocument()
  })
})
