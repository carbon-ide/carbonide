#!/usr/bin/env node
/** `npm run dist`: makes the downloads for the computer it runs on, and refuses to when they hold something wrong. */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'electron-builder'
import { builderConfig, ICONS_FOLDER, RELEASE_FOLDER, SAMPLE_FOLDER, SIGNING, willSign } from './config.mjs'
import { agentProblems, fileProblems, largestParts, machineProblems, packageFolders, readApp } from './contents.mjs'
import { drawIcons } from './icons.mjs'
import { noticesFor, packageInApp, packageOnDisk } from './notices.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
/** Linux and Windows on ARM would need checks of their own. */
const SUPPORTED = { darwin: ['arm64', 'x64'], win32: ['x64'], linux: ['x64'] }

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`

function filesIn(folder) {
  return readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
}

function bundledPackages() {
  return ['main', 'preload', 'renderer'].flatMap((part) => JSON.parse(readFileSync(join(root, 'out/bundled', `${part}.json`), 'utf8')))
}

/** Runs once the app is put together, before it is signed and packed into the downloads. */
function finishApp({ appOutDir, packager }) {
  const resources = packager.getResourcesDir(appOutDir)
  const files = readApp(appOutDir, resources)
  const bundled = bundledPackages()
  const needed = ['package.json', 'out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html', 'resources/icon.png', ...filesIn(SAMPLE_FOLDER)]
  const problems = [
    ...agentProblems(files, bundled),
    ...machineProblems(files, { platform: process.platform, arch: process.arch }),
    ...fileProblems(files, needed)
  ]
  if (problems.length > 0) {
    throw new Error(`The app must not be handed out like this:\n${problems.map((problem) => `- ${problem}`).join('\n')}`)
  }
  const packages = [
    ...packageFolders(files).map((folder) => packageInApp(files, folder)),
    ...bundled.map((folder) => packageOnDisk(join(root, folder)))
  ]
  const font = readFileSync(join(root, 'src/renderer/public/licenses/SplineSansMono-OFL.txt'), 'utf8').trim()
  writeFileSync(join(resources, 'THIRD-PARTY-NOTICES.txt'), noticesFor(packages, [`Spline Sans Mono\nLicense: OFL-1.1\n\n${font}`]))
  copyFileSync(join(root, 'LICENSE'), join(resources, 'LICENSE.txt'))
  const total = files.reduce((sum, { size }) => sum + size, 0)
  console.log(`The app holds nothing of an agent. It takes ${megabytes(total)}, most of it for:`)
  for (const [name, size] of largestParts(files)) {
    console.log(`  ${megabytes(size).padStart(9)}  ${name}`)
  }
}

async function main() {
  process.chdir(root)
  if (!SUPPORTED[process.platform]?.includes(process.arch)) {
    throw new Error(`There is no download for ${process.platform} on ${process.arch}.`)
  }
  for (const name of Object.values(SIGNING).flat()) {
    // GitHub sets the variable of a secret that does not exist to an empty text.
    if (process.env[name] === '') {
      delete process.env[name]
    }
  }
  const signed = willSign(process.env, process.platform)
  console.log(`Building for ${process.platform} ${process.arch}, ${signed ? 'signed' : 'unsigned'}.`)
  // Downloads of another version would end up in the same release.
  rmSync(RELEASE_FOLDER, { recursive: true, force: true })

  const vite = spawnSync(process.execPath, [join('node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build', '--logLevel', 'warn'], { stdio: 'inherit' })
  if (vite.status !== 0) {
    throw new Error('The build of the code failed.')
  }

  mkdirSync(ICONS_FOLDER, { recursive: true })
  const icons = drawIcons(join('resources', 'icon.svg'))
  writeFileSync(join(ICONS_FOLDER, 'icon.png'), icons.icon)
  writeFileSync(join(ICONS_FOLDER, 'icon-mac.png'), icons.mac)

  const made = await build({
    projectDir: root,
    publish: 'never',
    config: builderConfig({ platform: process.platform, arch: process.arch, signed, afterPack: finishApp })
  })
  // The notes of a release say which downloads are signed.
  const { platform, arch } = process
  writeFileSync(join(RELEASE_FOLDER, `build-${platform}-${arch}.json`), `${JSON.stringify({ platform, arch, signed })}\n`)
  for (const file of made.filter((path) => existsSync(path))) {
    console.log(`${megabytes(statSync(file).size).padStart(9)}  ${relative(root, file)}`)
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
