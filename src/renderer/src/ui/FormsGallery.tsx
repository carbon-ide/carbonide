import { useState, type ReactElement } from 'react'
import { Button } from './Button'
import { Checkbox } from './Checkbox'
import { Field } from './Field'
import { IconButton } from './IconButton'
import { PlusIcon } from './icons/Icon'
import { SearchField } from './SearchField'
import { Select } from './Select'
import { Toggle } from './Toggle'

const THEME_OPTIONS = [
  { value: 'graphite', label: 'Graphite' },
  { value: 'docs', label: 'Docs' }
]

export function FormsGallery(): ReactElement {
  const [name, setName] = useState('carbon-ui')
  const [query, setQuery] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [accepted, setAccepted] = useState(false)
  const [theme, setTheme] = useState('graphite')

  return (
    <section className="forms-gallery" aria-labelledby="forms-gallery-title">
      <h1 id="forms-gallery-title">A4.F1 — Forms & inputs</h1>
      <p className="forms-gallery__lead">
        Button · IconButton · Field · SearchField · Toggle · Checkbox · Select — icons 12/16
      </p>

      <section className="forms-gallery__section">
        <h2>Button</h2>
        <div className="forms-gallery__row">
          <Button>Run</Button>
          <Button kind="secondary">Run</Button>
          <Button kind="ghost">Cancel</Button>
          <Button kind="danger">Delete</Button>
          <Button kind="success">Save</Button>
          <Button size="small">Run</Button>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>Button states (Primary)</h2>
        <div className="forms-gallery__row">
          <Button>Run</Button>
          <Button disabled>Run</Button>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>IconButton</h2>
        <div className="forms-gallery__row">
          <IconButton label="Add">
            <PlusIcon size={16} />
          </IconButton>
          <IconButton label="Add filled" variant="filled">
            <PlusIcon size={16} />
          </IconButton>
          <IconButton label="Add selected" variant="selected">
            <PlusIcon size={16} />
          </IconButton>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>Field</h2>
        <div className="forms-gallery__row">
          <Field label="Name" value={name} onChange={(event) => setName(event.target.value)} />
          <Field label="Placeholder" placeholder="Placeholder" />
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>SearchField</h2>
        <div className="forms-gallery__row">
          <SearchField value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>Toggle</h2>
        <div className="forms-gallery__row">
          <Toggle checked={enabled} onCheckedChange={setEnabled}>
            Enabled
          </Toggle>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>Checkbox</h2>
        <div className="forms-gallery__row">
          <Checkbox checked={accepted} onChange={(event) => setAccepted(event.target.checked)}>
            Accept
          </Checkbox>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>Select</h2>
        <div className="forms-gallery__row">
          <Select label="Theme" options={THEME_OPTIONS} value={theme} onValueChange={setTheme} />
        </div>
        <p className="forms-gallery__code">theme = {theme}</p>
      </section>
    </section>
  )
}
