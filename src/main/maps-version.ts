import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/**
 * Names the code that makes the maps, so a saved map of other code is not used. The code can change without a new
 * version, during development and between two downloads, so the built file of the thread that makes them counts too. It has
 * the names of its parts in it, which change with their text.
 */
export function mapsVersion(version: string, threadPath: string): string {
  try {
    return `${version}+${createHash('sha256').update(readFileSync(threadPath)).digest('hex').slice(0, 16)}`
  } catch {
    // No saved map has this name, so each project is read in full.
    return `${version}+${Date.now()}`
  }
}
