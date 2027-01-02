/** What electron-builder makes, and what goes into it. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const APP_ID = 'io.github.carbon-ide.carbonide'
/** Everything that a release makes. Git ignores it. */
export const RELEASE_FOLDER = 'release'
export const ICONS_FOLDER = join(RELEASE_FOLDER, '.icons')
/** The sample project. The start screen takes it from the same file. */
export const SAMPLE_FOLDER = JSON.parse(readFileSync(new URL('../../src/shared/sample.json', import.meta.url), 'utf8')).folder

const HOME = 'https://github.com/carbon-ide/carbonide-app'
const DESCRIPTION = 'A live map of your Next.js project, for working with coding agents'

/** Each list is what the workflow passes on from the secrets of the repository, under the names of electron-builder. */
export const SIGNING = {
  darwin: ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'],
  win32: ['WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD'],
  linux: []
}

/** Whether everything for signing is there. Throws when only a part of it is. */
export function willSign(env, platform) {
  const names = SIGNING[platform]
  const missing = names.filter((name) => !env[name])
  if (missing.length > 0 && missing.length < names.length) {
    throw new Error(`Signing needs ${missing.join(', ')} too. Set all of ${names.join(', ')}, or none for an unsigned app.`)
  }
  return names.length > 0 && missing.length === 0
}

/** The build for one computer. It holds the native packages that npm installed there, so it is only for that processor. */
export function builderConfig({ platform, arch, signed, afterPack }) {
  const name = (system, end = '') => `Carbonide-\${version}-${system}-${arch}${end}.\${ext}`
  return {
    appId: APP_ID,
    productName: 'Carbonide',
    copyright: 'Copyright © Carbonide',
    directories: { output: RELEASE_FOLDER, buildResources: ICONS_FOLDER },
    // The name also decides the folder of the user data. From the code it is `carbonide-app`, so a download and the code
    // never write the same settings, and each keeps its own through every update.
    extraMetadata: {
      name: 'carbonide',
      productName: 'Carbonide',
      description: DESCRIPTION,
      homepage: HOME,
      desktopName: 'carbonide.desktop'
    },
    // Of `node_modules`, electron-builder takes only the `dependencies`. The agents are not among them.
    files: [
      'package.json',
      'out/main/**',
      'out/preload/**',
      'out/renderer/**',
      `${SAMPLE_FOLDER}/**`,
      'resources/icon.png',
      '!**/*.{map,d.mts,d.cts}',
      '!node_modules/**/*.{test,spec}.*',
      '!node_modules/zod/src/**',
      // Carbonide only parses with it, which needs one file.
      '!node_modules/typescript/bin/**',
      '!node_modules/typescript/lib/*/**',
      '!node_modules/typescript/lib/!(typescript.js)'
    ],
    asar: true,
    asarUnpack: ['node_modules/@lydell/node-pty-*/**'],
    // The terminal comes with ready builds.
    npmRebuild: false,
    // `src/host/adapters/child.ts` starts the app itself as Node.
    electronFuses: { runAsNode: true },
    // The default needs FUSE 2, which current systems do not have any more.
    toolsets: { appimage: '1.0.3' },
    publish: null,
    forceCodeSigning: signed,
    afterPack,
    mac: {
      target: [{ target: 'dmg', arch }],
      category: 'public.app-category.developer-tools',
      icon: join(ICONS_FOLDER, 'icon-mac.png'),
      artifactName: name('macos'),
      // Apple silicon starts no app without any signature. This one names nobody, so macOS still warns.
      identity: signed ? undefined : '-',
      hardenedRuntime: signed,
      notarize: signed
    },
    dmg: { writeUpdateInfo: false },
    win: {
      target: [{ target: 'nsis', arch }],
      icon: join(ICONS_FOLDER, 'icon.png'),
      artifactName: name('windows', '-setup')
    },
    // For one user, so Windows never asks for an administrator, and the helper that would ask is left out.
    nsis: { oneClick: true, perMachine: false, packElevateHelper: false, differentialPackage: false },
    linux: {
      target: ['AppImage', 'deb'].map((target) => ({ target, arch })),
      category: 'Development',
      icon: join(ICONS_FOLDER, 'icon.png'),
      executableName: 'carbonide',
      artifactName: name('linux'),
      maintainer: 'Carbonide <carbon-ide@users.noreply.github.com>',
      syncDesktopName: true
    }
  }
}
