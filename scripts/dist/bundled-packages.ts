import { mkdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Plugin } from 'vite'

/** Lists the packages whose code went into this part of `out/`, for the license notices and the check of the downloads. */
export function bundledPackagesPlugin(part: string, root: string): Plugin {
  // electron-vite builds each `?modulePath` import, such as the host, on its own with this same plugin, and before the
  // build around it ends. Those builds write no files, so `writeBundle` would never run for them.
  const folders = new Set<string>()
  return {
    name: 'carbonide-bundled-packages',
    apply: 'build',
    generateBundle() {
      for (const id of this.getModuleIds()) {
        // With the outer folder for a package inside of another one. What stays outside of the bundle has no path here.
        const folder = /^\0?(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(id)?.[1]
        if (folder) {
          folders.add(relative(root, folder).replaceAll('\\', '/'))
        }
      }
      const target = join(root, 'out/bundled')
      mkdirSync(target, { recursive: true })
      writeFileSync(join(target, `${part}.json`), `${JSON.stringify([...folders].sort(), null, 2)}\n`)
    }
  }
}
