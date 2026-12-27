import { useState, type ReactElement } from 'react'
import { Button } from './Button'
import { CommandPalette, type CommandItem } from './CommandPalette'
import { Dialog } from './Dialog'
import { Field } from './Field'
import { Tooltip } from './Tooltip'

const COMMANDS: CommandItem[] = [
  { id: 'match-route', title: 'Match route', subtitle: 'Match route', shortcut: '↵', group: 'Nodes' },
  { id: 'map-fields', title: 'Map fields', subtitle: 'Map fields', shortcut: '⌘M', group: 'Nodes' },
  { id: 'merge', title: 'Merge', subtitle: 'Merge', shortcut: '⌘⇧M', group: 'Nodes' },
  { id: 'run-graph', title: 'Run graph', subtitle: 'Run graph', shortcut: '⌘R', group: 'Nodes' },
  { id: 'validate', title: 'Validate', subtitle: 'Validate', shortcut: '⌘.', group: 'Nodes' }
]

export function OverlaysGallery(): ReactElement {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [formOpen, setFormOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [dialogResult, setDialogResult] = useState('idle')
  const [rename, setRename] = useState('auth-gateway')
  const [command, setCommand] = useState('none')

  return (
    <section className="forms-gallery overlays-gallery" aria-labelledby="overlays-gallery-title">
      <h1 id="overlays-gallery-title">A4.F4 — Overlays</h1>
      <p className="forms-gallery__lead">
        Tooltip · Dialog · Command Palette — icons 16
      </p>

      <section className="forms-gallery__section">
        <h2>Tooltip (meta 11 · radius 6 · single + multi)</h2>
        <div className="overlays-gallery__panel">
          <div className="overlays-gallery__tooltip-row">
            <Tooltip content="Open in graph" />
            <Tooltip
              lines="multi"
              content={
                <>
                  <p>Presence follows this file.</p>
                  <p>Click to focus the peer.</p>
                </>
              }
            />
          </div>
          <Tooltip content="Open in graph">
            <Button kind="secondary">Hover for tip</Button>
          </Tooltip>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>Dialog (Confirm Danger · Form + Field · radius 8)</h2>
        <div className="overlays-gallery__panel overlays-gallery__dialogs">
          <Dialog
            inline
            open
            kind="confirm"
            title="Delete this node?"
            description="This removes the node from the graph. Connected edges will be cleared."
            onCancel={() => setDialogResult('confirm-cancel')}
            onConfirm={() => setDialogResult('deleted')}
          />
          <Dialog
            inline
            open
            kind="form"
            title="Rename node"
            description="Choose a clear name. It shows up in search and the inspector."
            onCancel={() => setDialogResult('form-cancel')}
            onConfirm={() => setDialogResult(`saved:${rename}`)}
          >
            <Field
              label="Name"
              value={rename}
              onChange={(event) => setRename(event.target.value)}
            />
          </Dialog>
        </div>
        <div className="forms-gallery__row">
          <Button kind="secondary" onClick={() => setConfirmOpen(true)}>
            Open confirm
          </Button>
          <Button kind="secondary" onClick={() => setFormOpen(true)}>
            Open form
          </Button>
        </div>
        <p className="forms-gallery__code">dialog = {dialogResult}</p>
      </section>

      <section className="forms-gallery__section">
        <h2>Command Palette (SearchField + ListItem density + Kbd)</h2>
        <div className="overlays-gallery__panel">
          <CommandPalette inline items={COMMANDS} onSelect={setCommand} />
        </div>
        <div className="forms-gallery__row">
          <Button kind="secondary" onClick={() => setPaletteOpen(true)}>
            Open palette
          </Button>
        </div>
        <p className="forms-gallery__code">command = {command}</p>
      </section>

      <Dialog
        open={confirmOpen}
        kind="confirm"
        title="Delete this node?"
        description="This removes the node from the graph. Connected edges will be cleared."
        onOpenChange={setConfirmOpen}
        onCancel={() => setDialogResult('confirm-cancel')}
        onConfirm={() => setDialogResult('deleted')}
      />
      <Dialog
        open={formOpen}
        kind="form"
        title="Rename node"
        description="Choose a clear name. It shows up in search and the inspector."
        onOpenChange={setFormOpen}
        onCancel={() => setDialogResult('form-cancel')}
        onConfirm={() => setDialogResult(`saved:${rename}`)}
      >
        <Field label="Name" value={rename} onChange={(event) => setRename(event.target.value)} />
      </Dialog>
      <CommandPalette
        open={paletteOpen}
        items={COMMANDS}
        onOpenChange={setPaletteOpen}
        onSelect={setCommand}
      />
    </section>
  )
}
