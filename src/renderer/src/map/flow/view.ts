/** The two views of the map: the pages and how you get from one to the next, or every file. */
export type MapView = 'flow' | 'files'

/** With more pages than this, a project opens on its files. */
export const MAX_FLOW_PAGES = 60

const storageKey = (root: string): string => `carbonide.map-view:${root}`

/** What the user chose last for a project, or null without a choice. */
export function readMapView(root: string): MapView | null {
  try {
    const saved = localStorage.getItem(storageKey(root))
    return saved === 'flow' || saved === 'files' ? saved : null
  } catch {
    return null
  }
}

export function saveMapView(root: string, view: MapView): void {
  try {
    localStorage.setItem(storageKey(root), view)
  } catch {
    // The switch still works, the choice only does not come back.
  }
}

export function defaultMapView(pageCount: number): MapView {
  return pageCount > 0 && pageCount <= MAX_FLOW_PAGES ? 'flow' : 'files'
}
