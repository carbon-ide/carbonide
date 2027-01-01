import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'electron-vite'
import { afterEach, expect, it } from 'vitest'

let root = null

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

it('lists the packages of the code and of the files that are built on their own', async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'carbonide-bundled-')))
  const plugin = fileURLToPath(new URL('./bundled-packages.ts', import.meta.url)).replaceAll('\\', '/')
  const files = {
    'electron.vite.config.mjs': [
      `import { bundledPackagesPlugin } from ${JSON.stringify(plugin)}`,
      `export default { main: { plugins: [bundledPackagesPlugin('main', ${JSON.stringify(root)})] } }`
    ].join('\n'),
    'package.json': '{ "name": "sample", "main": "./out/main/index.js" }',
    'node_modules/outer/package.json': '{ "name": "outer", "main": "index.js" }',
    'node_modules/outer/index.js': 'export const outer = 1',
    'node_modules/@scope/nested/package.json': '{ "name": "@scope/nested", "main": "index.js" }',
    'node_modules/@scope/nested/index.js': 'export const nested = 2',
    'src/main/index.js': "import path from './child?modulePath'\nimport { outer } from 'outer'\nconsole.log(path, outer)",
    'src/main/child.js': "import { nested } from '@scope/nested'\nconsole.log(nested)"
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), content)
  }
  await build({ root, configFile: join(root, 'electron.vite.config.mjs'), logLevel: 'silent', ignoreConfigWarning: true })
  expect(JSON.parse(readFileSync(join(root, 'out/bundled/main.json'), 'utf8'))).toEqual(['node_modules/@scope/nested', 'node_modules/outer'])
})
