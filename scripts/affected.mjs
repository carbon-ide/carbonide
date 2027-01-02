// A question to the saved map that the speed test times: what does a function affect? Everything that calls it, shows it
// or hands it over, what does that with those, and so on, and the pages that are in the files of them.
import { DatabaseSync } from 'node:sqlite'

export const MAX_STEPS = 10

/** `edgeKinds` and `nodeKinds` are the lists of `src/shared/graph.ts`, because the map keeps the numbers in them. */
export function openSavedMap(path, { edgeKinds, nodeKinds }) {
  const db = new DatabaseSync(path, { readOnly: true })
  const uses = ['calls', 'shows', 'passes'].map((kind) => edgeKinds.indexOf(kind)).join(', ')
  const find = db.prepare(`
    SELECT nodes.id FROM nodes JOIN files ON files.id = nodes.file
    WHERE files.path = ? AND nodes.label = ? AND nodes.kind = ${nodeKinds.indexOf('function')}`)
  // UNION leaves out what is there already with the same number of steps, so a circle ends at the last step.
  const affected = `
    WITH RECURSIVE reached (id, steps) AS (
      SELECT ?, 0
      UNION
      SELECT edges.source, reached.steps + 1 FROM reached JOIN edges ON edges.target = reached.id
      WHERE reached.steps < ${MAX_STEPS} AND edges.kind IN (${uses})
    ), affected AS (SELECT id, MIN(steps) AS steps FROM reached GROUP BY id)`
  const functions = db.prepare(`${affected}
    SELECT files.path AS file, nodes.label AS name, affected.steps AS steps
    FROM affected JOIN nodes ON nodes.id = affected.id JOIN files ON files.id = nodes.file WHERE affected.steps > 0`)
  const pages = db.prepare(`${affected}
    SELECT DISTINCT files.path AS file FROM nodes JOIN files ON files.id = nodes.file
    WHERE nodes.kind = ${nodeKinds.indexOf('route')}
      AND nodes.file IN (SELECT nodes.file FROM affected JOIN nodes ON nodes.id = affected.id)`)
  return {
    affects({ file, name }) {
      const found = find.get(file, name)
      if (!found) {
        throw new Error(`The saved map has no function ${name} in ${file}.`)
      }
      return { functions: functions.all(found.id), pages: pages.all(found.id).map((page) => page.file) }
    },
    close: () => db.close()
  }
}
