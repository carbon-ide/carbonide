import type { Graph } from '../../shared/graph'
import type { Board } from './map/board'
import type { ProjectFiles } from './map/files'

/**
 * The ids of everything on the board that can have a brief: its files, also those inside its folders, and what is in
 * them. `first` comes before the others. The whole project also has the features and capabilities, which have no card.
 * An id can be in here more than once.
 */
export function boardBriefs(
  graph: Graph,
  project: ProjectFiles,
  board: Board,
  first: string | null,
  isWholeProject: boolean
): string[] {
  const symbols = new Map<string, string[]>()
  for (const { id, file, symbol } of graph.nodes) {
    if (file !== null && symbol !== null) {
      const known = symbols.get(file)
      if (known) {
        known.push(id)
      } else {
        symbols.set(file, [id])
      }
    }
  }
  const paths = board.cards.flatMap((card) => (card.type === 'file' ? [card.id] : card.folder.paths))
  return [
    ...(first === null ? [] : [first]),
    ...paths.flatMap((path) => [...(project.files.get(path)?.nodeIds ?? []), ...(symbols.get(path) ?? [])]),
    ...(isWholeProject ? [...graph.groups, ...graph.nodes].map(({ id }) => id) : [])
  ]
}
