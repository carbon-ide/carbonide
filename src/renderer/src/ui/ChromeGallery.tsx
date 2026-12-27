import { useState, type ReactElement } from 'react'
import { Breadcrumbs } from './Breadcrumbs'
import { Card } from './Card'
import { IconButton } from './IconButton'
import {
  ArrowClockwiseIcon,
  GearIcon,
  MagnifyingGlassIcon,
  PlayIcon,
  SidebarIcon,
  StopIcon
} from './icons/Icon'
import { ListItem } from './ListItem'
import { Shell } from './Shell'
import { Tabs } from './Tabs'
import { Toolbar, ToolbarSeparator } from './Toolbar'

const TAB_ITEMS = [
  { id: 'canvas', label: 'Canvas' },
  { id: 'nodes-a', label: 'Nodes' },
  { id: 'nodes-b', label: 'Nodes' }
]

const FILES = [
  { id: 'default', hovered: false, selected: false },
  { id: 'hover', hovered: true, selected: false },
  { id: 'selected', hovered: false, selected: true }
]

export function ChromeGallery(): ReactElement {
  const [tab, setTab] = useState('canvas')
  const [crumb, setCrumb] = useState('main')
  const [toolbarAction, setToolbarAction] = useState('idle')
  const [file, setFile] = useState('selected')
  const [cardOpen, setCardOpen] = useState(false)

  return (
    <section className="forms-gallery chrome-gallery" aria-labelledby="chrome-gallery-title">
      <h1 id="chrome-gallery-title">A4.F3 — Navigation & layout chrome</h1>
      <p className="forms-gallery__lead">
        Tabs · Breadcrumbs · Toolbar · ListItem · Card · Shell — icons 12/16
      </p>

      <section className="forms-gallery__section">
        <h2>Toolbar (icons 16 · 28px hits)</h2>
        <Toolbar>
          <IconButton label="Sidebar" onClick={() => setToolbarAction('sidebar')}>
            <SidebarIcon size={16} />
          </IconButton>
          <IconButton label="Play" variant="filled" onClick={() => setToolbarAction('play')}>
            <PlayIcon size={16} />
          </IconButton>
          <IconButton label="Stop" onClick={() => setToolbarAction('stop')}>
            <StopIcon size={16} />
          </IconButton>
          <IconButton label="Refresh" onClick={() => setToolbarAction('refresh')}>
            <ArrowClockwiseIcon size={16} />
          </IconButton>
          <ToolbarSeparator />
          <IconButton label="Search" onClick={() => setToolbarAction('search')}>
            <MagnifyingGlassIcon size={16} />
          </IconButton>
          <IconButton label="Settings" onClick={() => setToolbarAction('settings')}>
            <GearIcon size={16} />
          </IconButton>
        </Toolbar>
        <p className="forms-gallery__code">toolbar = {toolbarAction}</p>
      </section>

      <section className="forms-gallery__section">
        <h2>Tabs</h2>
        <Tabs items={TAB_ITEMS} value={tab} onValueChange={setTab} label="Workspace views" />
        <p className="forms-gallery__code">tab = {tab}</p>
      </section>

      <section className="forms-gallery__section">
        <h2>Breadcrumbs</h2>
        <Breadcrumbs
          items={[
            { id: 'workspace', label: 'Workspace', onSelect: () => setCrumb('Workspace') },
            { id: 'graph', label: 'graph', onSelect: () => setCrumb('graph') },
            { id: 'main', label: 'main' }
          ]}
        />
        <p className="forms-gallery__code">crumb = {crumb}</p>
      </section>

      <section className="forms-gallery__section">
        <h2>ListItem (A2 locked · radius 0)</h2>
        <div className="chrome-gallery__list">
          {FILES.map((row) => (
            <ListItem
              key={row.id}
              title="main.rs"
              subtitle="src/bin"
              meta="2.1k"
              hovered={row.hovered}
              selected={file === row.id || (row.selected && file === 'selected')}
              onClick={() => setFile(row.id)}
            />
          ))}
        </div>
        <p className="forms-gallery__code">file = {file}</p>
      </section>

      <section className="forms-gallery__section">
        <h2>Card (A2 locked · radius 8)</h2>
        <div className="forms-gallery__row">
          <Card title="Inspector">Card body content</Card>
          <Card
            title="Inspector"
            meta="Updated 2h ago"
            interactive
            onClick={() => setCardOpen(true)}
          >
            Project · main · ready
          </Card>
        </div>
        {cardOpen ? <p className="forms-gallery__code">card opened</p> : null}
      </section>

      <section className="forms-gallery__section">
        <h2>Shell (1px sash dividers)</h2>
        <Shell
          className="chrome-gallery__shell"
          title="Carbonide"
          left="Sidebar"
          center="Canvas"
          right="Inspector"
          bottom="Console"
        />
      </section>
    </section>
  )
}
