// Writes the list of packages that the app may download for Claude, Codex and Cursor, with their hashes.
// Claude and Cursor get the versions of package-lock.json, which are the ones that the tests run with.
// Codex is not a dependency, so its version is the one in the list, or the one after `--codex`.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const listPath = join(root, 'src/host/agent-packages.json')
const list = JSON.parse(readFileSync(listPath, 'utf8'))
const locked = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages

const CODEX_TARGETS = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'win32-x64': 'x86_64-pc-windows-msvc'
}

function lockedPackage(name) {
  const entry = locked[`node_modules/${name}`]
  if (!entry?.integrity?.startsWith('sha512-')) {
    throw new Error(`package-lock.json has no hash for ${name}.`)
  }
  return { name, version: entry.version, integrity: entry.integrity }
}

/** `main` is the file of the SDK that the host loads. */
function fromLock(sdk, main, others, programs) {
  const platforms = Object.keys(locked[`node_modules/${sdk}`].optionalDependencies)
    .sort()
    .map((name) => {
      const platform = name.slice(sdk.length + 1)
      return [platform, { ...lockedPackage(name), programs: programs(platform.startsWith('win32')) }]
    })
  return {
    version: lockedPackage(sdk).version,
    common: [{ ...lockedPackage(sdk), main }, ...others.map(lockedPackage)],
    platforms: Object.fromEntries(platforms)
  }
}

async function codex(version) {
  const platforms = await Promise.all(
    Object.entries(CODEX_TARGETS).map(async ([platform, target]) => {
      const full = `${version}-${platform}`
      const response = await fetch(`https://registry.npmjs.org/@openai/codex/${full}`)
      if (!response.ok) {
        throw new Error(`The registry answered ${response.status} for @openai/codex@${full}.`)
      }
      const { dist } = await response.json()
      if (!dist?.integrity?.startsWith('sha512-')) {
        throw new Error(`The registry has no hash for @openai/codex@${full}.`)
      }
      return [
        platform,
        {
          name: '@openai/codex',
          folder: `@openai/codex-${platform}`,
          version: full,
          integrity: dist.integrity,
          programs: [`vendor/${target}/bin/codex${platform.startsWith('win32') ? '.exe' : ''}`]
        }
      ]
    })
  )
  return { version, common: [], platforms: Object.fromEntries(platforms) }
}

const flag = process.argv.indexOf('--codex')
const next = {
  claude: fromLock('@anthropic-ai/claude-agent-sdk', 'sdk.mjs', ['zod'], (windows) => [windows ? 'claude.exe' : 'claude']),
  codex: await codex(flag > 0 ? process.argv[flag + 1] : list.codex.version),
  cursor: fromLock('@cursor/sdk', 'dist/esm/index.js', ['@statsig/client-core', '@statsig/js-client', 'zod'], (windows) =>
    windows ? ['bin/rg.exe'] : ['bin/rg', 'bin/cursorsandbox']
  )
}
writeFileSync(listPath, `${JSON.stringify(next, null, 2)}\n`)
for (const [agent, { version, platforms }] of Object.entries(next)) {
  console.log(`${agent} ${version}: ${Object.keys(platforms).join(', ')}`)
}
