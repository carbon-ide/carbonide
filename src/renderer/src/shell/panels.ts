import { useCallback, useEffect, useRef, useState } from 'react'
import { DEFAULT_PANELS, PANEL_LIMITS, clampPanel, type Panel, type PanelLayout } from '../../../shared/panels'

/** The sizes of the frame in pixels. The styles of the shell use the same ones. */
const TITLE_BAR = 40
const STATUS_BAR = 28
const MARGIN = 8
const GAP = 6
/** The center does not get smaller than this while a panel can give way. */
export const MIN_CENTER = { width: 360, height: 160 }
/** The part of the window height that the bottom panel can take. */
const MAX_BOTTOM = 0.6

type Side = 'left' | 'right'
export type WindowSize = { width: number; height: number }
export type FittedPanel = { size: number; open: boolean; min: number; max: number }

/**
 * The panels as they fit into the window. The saved sizes stay as they are, so a panel gets its size back when the
 * window grows. `keep` is the side panel that the user touched last. The other one gives way first.
 */
export function fitPanels(layout: PanelLayout, window: WindowSize, keep: Side = 'right'): Record<Panel, FittedPanel> {
  const other: Side = keep === 'right' ? 'left' : 'right'
  const { left, right, bottom } = PANEL_LIMITS
  const room = window.width - 2 * MARGIN - MIN_CENTER.width
  const bothFit = left.min + right.min + 2 * GAP <= room
  const open = { [keep]: layout[keep].open, [other]: layout[other].open && (bothFit || !layout[keep].open) } as Record<
    Side,
    boolean
  >
  const space = room - GAP * [open.left, open.right].filter(Boolean).length
  const fit = (panel: Side, taken: number): number =>
    Math.max(PANEL_LIMITS[panel].min, Math.min(clampPanel(panel, layout[panel].size), space - taken))
  const maxOf = (panel: Side, beside: Side): number => {
    const { min, max } = PANEL_LIMITS[panel]
    return Math.max(min, Math.min(max, space - (open[beside] ? PANEL_LIMITS[beside].min : 0)))
  }
  const kept = fit(keep, open[other] ? PANEL_LIMITS[other].min : 0)
  const sizes = { [keep]: kept, [other]: fit(other, open[keep] ? kept : 0) } as Record<Side, number>

  const height = window.height - TITLE_BAR - STATUS_BAR - 2 * GAP - MIN_CENTER.height
  const maxHeight = Math.max(bottom.min, Math.floor(Math.min(window.height * MAX_BOTTOM, height)))
  return {
    left: { size: sizes.left, open: open.left, min: left.min, max: maxOf('left', 'right') },
    right: { size: sizes.right, open: open.right, min: right.min, max: maxOf('right', 'left') },
    bottom: {
      size: Math.min(clampPanel('bottom', layout.bottom.size), maxHeight),
      open: layout.bottom.open,
      min: bottom.min,
      max: maxHeight
    }
  }
}

function useWindowSize(): WindowSize {
  const read = (): WindowSize => ({ width: window.innerWidth, height: window.innerHeight })
  const [size, setSize] = useState(read)
  useEffect(() => {
    const update = (): void => setSize(read())
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  return size
}

export type PanelDrag = { panel: Panel; size: number; closing: boolean }

export type Panels = {
  shown: Record<Panel, FittedPanel>
  drag: PanelDrag | null
  /** Shows a size without saving it, while an edge is dragged. */
  dragTo: (drag: PanelDrag) => void
  /** Saves what the drag showed. A panel that was dragged closed keeps the size from before. */
  drop: () => void
  cancelDrag: () => void
  resize: (panel: Panel, size: number) => void
  reset: (panel: Panel) => void
  setOpen: (panel: Panel, open: boolean) => void
  toggle: (panel: Panel) => void
}

/** `saved` is the layout of the open project. Without a project, a change lasts until one opens. */
export function usePanels(
  root: string | null,
  saved: PanelLayout | undefined,
  save: (root: string, layout: PanelLayout) => void
): Panels {
  const size = useWindowSize()
  const [unsaved, setUnsaved] = useState(DEFAULT_PANELS)
  const [keep, setKeep] = useState<Side>('right')
  const [drag, setDrag] = useState<PanelDrag | null>(null)
  const layout = root === null ? unsaved : (saved ?? DEFAULT_PANELS)
  const shown = fitPanels(
    // A panel that is about to close stays until the edge is let go, so the user can still turn back.
    drag ? { ...layout, [drag.panel]: { size: drag.size, open: true } } : layout,
    size,
    keep
  )
  const latest = useRef({ root, layout, save, shown, drag })
  latest.current = { root, layout, save, shown, drag }

  const change = useCallback((panel: Panel, next: Partial<PanelLayout[Panel]>): void => {
    const { root, layout, save } = latest.current
    const changed = { ...layout, [panel]: { ...layout[panel], ...next } }
    latest.current.layout = changed
    if (panel !== 'bottom') {
      setKeep(panel)
    }
    if (root === null) {
      setUnsaved(changed)
    } else {
      save(root, changed)
    }
  }, [])

  const dragTo = useCallback((next: PanelDrag): void => {
    latest.current.drag = next
    if (next.panel !== 'bottom') {
      setKeep(next.panel)
    }
    setDrag(next)
  }, [])
  const cancelDrag = useCallback((): void => {
    latest.current.drag = null
    setDrag(null)
  }, [])
  const drop = useCallback((): void => {
    const { drag } = latest.current
    cancelDrag()
    if (drag) {
      change(drag.panel, drag.closing ? { open: false } : { size: drag.size, open: true })
    }
  }, [cancelDrag, change])
  const resize = useCallback((panel: Panel, next: number) => change(panel, { size: clampPanel(panel, next) }), [change])
  const reset = useCallback((panel: Panel) => change(panel, { size: DEFAULT_PANELS[panel].size }), [change])
  const setOpen = useCallback(
    (panel: Panel, open: boolean): void => {
      // A panel that only gave way to a small window is not on screen, so opening it takes the place of the other one.
      if (latest.current.shown[panel].open !== open) {
        change(panel, { open })
      }
    },
    [change]
  )
  const toggle = useCallback((panel: Panel) => setOpen(panel, !latest.current.shown[panel].open), [setOpen])

  return { shown, drag, dragTo, drop, cancelDrag, resize, reset, setOpen, toggle }
}
