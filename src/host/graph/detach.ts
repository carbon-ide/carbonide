/**
 * Copies plain data that was cut out of a source file. V8 can store a substring as a reference to
 * the string it came from, so one short name would otherwise keep the text of its whole file alive.
 */
export function detachFromSource<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
