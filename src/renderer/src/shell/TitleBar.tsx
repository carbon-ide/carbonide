import { useEffect, useState, type ReactElement } from 'react'
import type { CarbonideApi } from '../../../shared/ipc'
import type { Panel } from '../../../shared/panels'
import { LogoMark } from '../LogoMark'
import { IconButton, MenuBar, type Menu } from '../ui'
import {
  BottomPanelIcon,
  CloseIcon,
  MagnifyingGlassIcon,
  MaximizeIcon,
  MinimizeIcon,
  RestoreIcon,
  RightPanelIcon,
  SidebarIcon
} from '../ui/icons/Icon'

const PANEL_BUTTONS = [
  { panel: 'left', label: 'Sidebar', Icon: SidebarIcon },
  { panel: 'bottom', label: 'Bottom panel', Icon: BottomPanelIcon },
  { panel: 'right', label: 'Chat panel', Icon: RightPanelIcon }
] as const

/** Windows and Linux. macOS draws its own buttons on the left. */
function WindowControls({ frame }: { frame: CarbonideApi['frame'] | undefined }): ReactElement {
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    if (!frame) {
      return
    }
    let heard = false
    const stop = frame.onMaximized((next) => {
      heard = true
      setMaximized(next)
    })
    void frame.isMaximized().then((now) => {
      // An event that arrived in the meantime is newer than this answer.
      if (!heard) {
        setMaximized(now)
      }
    })
    return () => {
      heard = true
      stop()
    }
  }, [frame])
  return (
    // They also work while a dialog is open, so a click must not take the focus out of it.
    <div
      className="title-bar__window"
      role="group"
      aria-label="Window"
      onMouseDown={(event) => event.preventDefault()}
    >
      <IconButton label="Minimize" onClick={() => void frame?.control('minimize')}>
        <MinimizeIcon size={16} />
      </IconButton>
      <IconButton label={maximized ? 'Restore' : 'Maximize'} onClick={() => void frame?.control('toggle-maximize')}>
        {maximized ? <RestoreIcon size={16} /> : <MaximizeIcon size={16} />}
      </IconButton>
      <IconButton label="Close" className="title-bar__close" onClick={() => void frame?.control('close')}>
        <CloseIcon size={16} />
      </IconButton>
    </div>
  )
}

export function TitleBar({
  frame,
  mac,
  menus,
  onCommand,
  status,
  project,
  searches,
  shown,
  onToggle,
  onOpenPalette
}: {
  frame: CarbonideApi['frame'] | undefined
  mac: boolean
  menus: Menu[]
  onCommand: (id: string) => void
  /** What the open thread does. Null when the user does not want it here. */
  status: string | null
  /** The name of the open project. */
  project: string | null
  /** What the palette can do now. */
  searches: string
  /** The open panels. Null while there is no project, because no panel can open then. */
  shown: Record<Panel, boolean> | null
  onToggle: (panel: Panel) => void
  onOpenPalette: () => void
}): ReactElement {
  return (
    <header className={mac ? 'title-bar title-bar--mac' : 'title-bar'}>
      <div className="title-bar__start">
        <p className="title-bar__mark">
          <LogoMark size={18} />
          <span className="ui-visually-hidden">Carbonide</span>
        </p>
        <MenuBar menus={menus} onSelect={onCommand} label="Menus" />
        {status ? <p className="title-bar__status">{status}</p> : null}
      </div>
      <button
        type="button"
        className="title-bar__field"
        aria-haspopup="dialog"
        aria-keyshortcuts={mac ? 'Meta+K' : 'Control+K'}
        onClick={onOpenPalette}
      >
        <MagnifyingGlassIcon size={16} />
        {project ? <span className="title-bar__project">{project}</span> : null}
        <span className="title-bar__hint">{searches}</span>
        <span className="title-bar__keys" aria-hidden="true">
          {mac ? 'Cmd K' : 'Ctrl K'}
        </span>
      </button>
      <div className="title-bar__end">
        <div className="title-bar__panels" role="group" aria-label="Panels">
          {PANEL_BUTTONS.map(({ panel, label, Icon }) => (
            <IconButton
              key={panel}
              label={label}
              title={
                shown ? `${shown[panel] ? 'Hide' : 'Show'} the ${label.toLowerCase()}` : `${label}, once a project is open`
              }
              aria-pressed={shown?.[panel] ?? false}
              disabled={!shown}
              onClick={() => onToggle(panel)}
            >
              <Icon size={16} />
            </IconButton>
          ))}
        </div>
        {mac ? null : <WindowControls frame={frame} />}
      </div>
    </header>
  )
}
