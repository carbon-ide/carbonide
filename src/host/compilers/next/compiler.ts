import type { GraphCompiler } from '../types'
import { loadProject } from './load'
import { inspectNextProject } from './project'

export const nextCompiler: GraphCompiler = {
  id: 'next',
  async detect(root) {
    return inspectNextProject(root)
  },
  async load(root, report, reuse) {
    return loadProject(root, report, reuse)
  }
}
