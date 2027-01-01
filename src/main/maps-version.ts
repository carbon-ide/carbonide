import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/**
 * Names the code that makes the maps, so a saved map of other code is not used. While Carbonide is developed, its code
 * changes without a new version, so the built file of the host counts too. It has the names of its parts in it, which
 * change with their text.
 */
export function mapsVersion(version: string, isPackaged: boolean, hostPath: string): string {
  if (isPackaged) {
    return version
  }
  try {
    return `${version}+${createHash('sha256').update(readFileSync(hostPath)).digest('hex').slice(0, 16)}`
  } catch {
    // No saved map has this name, so each project is read in full.
    return `${version}+${Date.now()}`
  }
}
