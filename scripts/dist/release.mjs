#!/usr/bin/env node
/**
 * The steps of `.github/workflows/release.yml` that are more than one command.
 * `tag <tag>` stops when the tag is not the version in `package.json`.
 * `collect <folder>` checks that all downloads are there, and writes their checksums and `notes.md` next to them.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')

/** Every build of a release, with the end of the names of its downloads. */
const BUILDS = [
  { platform: 'darwin', arch: 'arm64', title: 'macOS on Apple silicon', ends: ['macos-arm64.dmg'] },
  { platform: 'darwin', arch: 'x64', title: 'macOS on Intel', ends: ['macos-x64.dmg'] },
  { platform: 'win32', arch: 'x64', title: 'Windows on x64', ends: ['windows-x64-setup.exe'] },
  { platform: 'linux', arch: 'x64', title: 'Linux on x64', ends: ['linux-x64.AppImage', 'linux-x64.deb'] }
]

/** Says what is wrong with the tag, or returns null. */
export function tagProblem(tag, version) {
  return tag === `v${version}`
    ? null
    : `The tag ${tag} does not match version ${version} in package.json. Set the version first, then tag that commit as v${version}.`
}

export const downloadsOf = (version) => BUILDS.flatMap(({ ends }) => ends.map((end) => `Carbonide-${version}-${end}`))

export const checksumsName = (version) => `Carbonide-${version}-SHA256SUMS.txt`

/** The format of `sha256sum`, which can also check it. */
export function checksums(names, read) {
  return names.map((name) => `${createHash('sha256').update(read(name)).digest('hex')}  ${name}\n`).join('')
}

/** `builds` is what each `npm run dist` wrote about itself. */
export function releaseNotes(version, builds) {
  const rows = BUILDS.map(({ platform, arch, title, ends }) => {
    const build = builds.find((entry) => entry.platform === platform && entry.arch === arch)
    if (!build) {
      throw new Error(`Nothing says whether the build for ${title} is signed.`)
    }
    const files = ends.map((end) => `\`Carbonide-${version}-${end}\``).join(' or ')
    return { platform, signed: build.signed, row: `| ${title} | ${files} | ${build.signed ? 'signed' : 'unsigned'} |` }
  })
  // Linux checks no signature when it opens an app.
  const warns = rows.some(({ platform, signed }) => !signed && platform !== 'linux')
  return [
    '| System | Download | Signature |',
    '| --- | --- | --- |',
    ...rows.map(({ row }) => row),
    '',
    ...(warns
      ? [
          `The system warns when you open an unsigned download. [How to open it](https://github.com/carbon-ide/carbonide-app/blob/v${version}/README.md#open-an-unsigned-download) says what to do.`,
          ''
        ]
      : []),
    'The downloads contain no coding agent.',
    '',
    `\`${checksumsName(version)}\` has the SHA-256 checksum of each file.`,
    ''
  ].join('\n')
}

export function collect(folder, version) {
  const names = readdirSync(folder)
  const downloads = downloadsOf(version)
  const missing = downloads.filter((name) => !names.includes(name))
  if (missing.length > 0) {
    throw new Error(`The release is missing ${missing.join(', ')}.`)
  }
  const builds = names.filter((name) => /^build-.*\.json$/.test(name)).map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')))
  const notes = releaseNotes(version, builds)
  writeFileSync(join(folder, checksumsName(version)), checksums(downloads, (name) => readFileSync(join(folder, name))))
  writeFileSync(join(folder, 'notes.md'), notes)
}

function main([command, value]) {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  if (command === 'tag' && value) {
    const problem = tagProblem(value, version)
    if (problem) {
      throw new Error(problem)
    }
  } else if (command === 'collect' && value) {
    collect(value, version)
  } else {
    throw new Error('Use `release.mjs tag <tag>` or `release.mjs collect <folder>`.')
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
