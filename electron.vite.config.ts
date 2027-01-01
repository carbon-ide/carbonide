import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import { bundledPackagesPlugin } from './scripts/dist/bundled-packages'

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

export default defineConfig({
  main: {
    build: {
      // The downloads leave out the agents, so nothing of them may get into the bundle. The Cursor SDK also finds its
      // platform binaries next to its own files.
      externalizeDeps: { include: ['@anthropic-ai/claude-agent-sdk', '@cursor/sdk'] }
    },
    plugins: [bundledPackagesPlugin('main', __dirname)]
  },
  preload: {
    plugins: [bundledPackagesPlugin('preload', __dirname)]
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
    plugins: [react(), launchTokenPlugin(), bundledPackagesPlugin('renderer', __dirname)]
  }
})
