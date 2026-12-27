export const PANELS = ['left', 'bottom', 'right'] as const
export type Panel = (typeof PANELS)[number]

/** `size` is the width, or the height of the bottom panel. A closed panel keeps the size that it comes back with. */
export type PanelState = { size: number; open: boolean }
export type PanelLayout = Record<Panel, PanelState>

export const DEFAULT_PANELS: PanelLayout = {
  left: { size: 224, open: true },
  bottom: { size: 214, open: true },
  right: { size: 344, open: true }
}

/** The height of the bottom panel is also limited by the height of the window. */
export const PANEL_LIMITS: Record<Panel, { min: number; max: number }> = {
  left: { min: 180, max: 420 },
  bottom: { min: 120, max: 10_000 },
  right: { min: 280, max: 640 }
}

export function clampPanel(panel: Panel, size: number): number {
  const { min, max } = PANEL_LIMITS[panel]
  return Math.round(Math.min(max, Math.max(min, size)))
}

/** Reads each part on its own, so one that is missing or wrong does not reset the others. */
export function parsePanelLayout(value: unknown): PanelLayout | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const raw = value as Partial<Record<Panel, Partial<PanelState> | null>>
  const read = (panel: Panel): PanelState => {
    const { size, open } = raw[panel] ?? {}
    return {
      size:
        typeof size === 'number' && Number.isFinite(size) ? clampPanel(panel, size) : DEFAULT_PANELS[panel].size,
      open: typeof open === 'boolean' ? open : DEFAULT_PANELS[panel].open
    }
  }
  return { left: read('left'), bottom: read('bottom'), right: read('right') }
}

/** The panels of each project, by the path of the project. */
export function parsePanels(value: unknown): Record<string, PanelLayout> {
  const entries: Array<[string, unknown]> = value && typeof value === 'object' ? Object.entries(value) : []
  return Object.fromEntries(
    entries.flatMap(([root, saved]) => {
      const layout = parsePanelLayout(saved)
      return layout ? [[root, layout] as const] : []
    })
  )
}
