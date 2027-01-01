/** Starts each line about loading the map, so the main process can tell them from other output of the host. */
export const MAP_LOG = '[map]'
/** Starts the first line when a project is opened. */
export const MAP_OPENING = `${MAP_LOG} Opening`

/** `1.2 s` */
export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}
