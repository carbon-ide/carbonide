import { mkdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

function launchTokenPlugin(): Plugin {
  return {
    name: 'carbonide-launch-token',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?')[0]
        if (path !== '/__carbonide-launch') {
          next()
          return
        }

        const token = process.env.CARBONIDE_DEV_LAUNCH_TOKEN
        if (!token) {
          res.statusCode = 404
          res.end()
          return
        }

        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.end(token)
      })
    }
  }
}

/** Lists the packages whose code went into this part of `out/`, for the license notices and the check of the downloads. */
function bundledPackagesPlugin(part: string): Plugin {
  return {
    name: 'carbonide-bundled-packages',
    apply: 'build',
    writeBundle() {
      const folders = new Set<string>()
      for (const id of this.getModuleIds()) {
        // With the outer folder for a package inside of another one. What stays outside of the bundle has no path here.
        const folder = /^\0?(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(id)?.[1]
        if (folder) {
          folders.add(relative(__dirname, folder).replaceAll('\\', '/'))
        }
      }
      mkdirSync(BUNDLED_FOLDER, { recursive: true })
      writeFileSync(join(BUNDLED_FOLDER, `${part}.json`), `${JSON.stringify([...folders].sort(), null, 2)}\n`)
    }
  }
}

const BUNDLED_FOLDER = resolve('out/bundled')

export default defineConfig({
  main: {
    build: {
      // The downloads leave out the agents, so nothing of them may get into the bundle. The Cursor SDK also finds its
      // platform binaries next to its own files.
      externalizeDeps: { include: ['@anthropic-ai/claude-agent-sdk', '@cursor/sdk'] }
    },
    plugins: [bundledPackagesPlugin('main')]
  },
  preload: {
    plugins: [bundledPackagesPlugin('preload')]
  },
  renderer: {
    build: {
      // The page allows no fonts from data URLs, which the smallest math fonts would become.
      assetsInlineLimit: (path) => (/\.(?:woff2?|ttf)$/.test(path) ? false : undefined)
    },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react(), launchTokenPlugin(), bundledPackagesPlugin('renderer')]
  }
})
