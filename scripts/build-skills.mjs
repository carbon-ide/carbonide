/** Bundles the script of the update skill from the app's own brief code. The result is committed. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

export const SCRIPT_PATH = join(root, '.carbon/skills/update/scripts/briefs.mjs')

export async function bundleBriefsScript() {
  const result = await build({
    root,
    configFile: false,
    logLevel: 'error',
    publicDir: false,
    build: {
      write: false,
      ssr: 'src/host/briefs/script.ts',
      target: 'node18',
      minify: false,
      rollupOptions: {
        // Importing the app's files does nothing by itself. Without this, their unused constants, such as
        // `constants.O_RDONLY | constants.O_NONBLOCK`, stay behind as bare statements.
        treeshake: { moduleSideEffects: false },
        output: {
          format: 'es',
          banner: '// Built by `npm run build:skills` from src/host/briefs/script.ts in carbonide-app. Do not edit.'
        }
      }
    }
  })
  const { output } = Array.isArray(result) ? result[0] : result
  if (output.length !== 1 || output[0].type !== 'chunk') {
    throw new Error('The briefs script must be one file.')
  }
  const foreign = output[0].imports.filter((name) => !name.startsWith('node:'))
  if (foreign.length > 0) {
    throw new Error(`The briefs script must run in plain Node, but imports ${foreign.join(', ')}.`)
  }
  return output[0].code
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(dirname(SCRIPT_PATH), { recursive: true })
  writeFileSync(SCRIPT_PATH, await bundleBriefsScript())
}
