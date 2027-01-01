/** Collects the licenses of everything that Carbonide hands out from other people. */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** These allow handing out the package, also in a bundle, as long as their text comes with it. */
const ALLOWED = new Set([
  'MIT',
  'MIT-0',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
  'Apache-2.0',
  'Unlicense',
  'CC0-1.0',
  'BlueOak-1.0.0',
  'Python-2.0',
  'OFL-1.1'
])
/** Packages that can come without the text of their license, and the package of the same authors and repository that has it. */
const SAME_LICENSE = [
  [/^react-compiler-runtime$/, 'react'],
  [/^@lydell\/node-pty-/, '@lydell/node-pty']
]
const LICENSE_FILE =/^(?:licen[cs]e|copying|notice|thirdpartynotice)/i

/** Whether an SPDX expression leaves a choice that is allowed. One with both AND and OR is refused, so a person looks at it. */
export function isAllowed(expression) {
  if (typeof expression !== 'string') {
    return false
  }
  const plain = expression.replace(/[()]/g, ' ')
  if (/\sAND\s/.test(plain) && /\sOR\s/.test(plain)) {
    return false
  }
  return plain.split(/\s+OR\s+/).some((choice) => choice.split(/\s+AND\s+/).every((name) => ALLOWED.has(name.trim())))
}

/** A package on the disk, with its files by name. */
export function packageOnDisk(folder) {
  return { names: readdirSync(folder), read: (name) => readFileSync(join(folder, name), 'utf8') }
}

/** A package in the app, from the files of `readApp`. What is in the app counts, because it can differ from the disk. */
export function packageInApp(files, folder) {
  const own = new Map(
    files
      .filter(({ inApp }) => inApp?.startsWith(`${folder}/`) && !inApp.slice(folder.length + 1).includes('/'))
      .map((file) => [file.inApp.slice(folder.length + 1), file])
  )
  return { names: [...own.keys()], read: (name) => own.get(name).read().toString('utf8') }
}

/** Throws when the package does not clearly allow handing it out. */
export function readNotice({ names, read }) {
  const { name, version, license, homepage } = JSON.parse(read('package.json'))
  if (!isAllowed(license)) {
    throw new Error(`${name} ${version} has the license ${JSON.stringify(license)}, which does not clearly allow handing it out.`)
  }
  const texts = names
    .filter((file) => LICENSE_FILE.test(file))
    .sort()
    .map((file) => read(file).replaceAll('\r\n', '\n').trim())
  return { name, version, license, homepage, texts }
}

/** Throws when there is no text, because these licenses ask for it in every copy. */
function noticeText({ name, version, license, homepage, texts }, all) {
  const source = SAME_LICENSE.find(([pattern]) => pattern.test(name))?.[1]
  const found = texts.length > 0 ? texts : all.find((other) => other.name === source && other.license === license)?.texts
  if (!found?.length) {
    throw new Error(`${name} ${version} comes without the text of its license (${license}).`)
  }
  const head = [`${name} ${version}`, `License: ${license}`, ...(homepage ? [`Home: ${homepage}`] : [])]
  return [head.join('\n'), ...found].join('\n\n')
}

/** `extra` are ready texts for what is no package, such as a font. */
export function noticesFor(packages, extra = []) {
  const notices = new Map(packages.map(readNotice).map((notice) => [`${notice.name}@${notice.version}`, notice]))
  const sorted = [...notices].sort(([left], [right]) => (left < right ? -1 : 1)).map(([, notice]) => notice)
  const rule = `\n\n${'-'.repeat(80)}\n\n`
  const intro = [
    'Carbonide contains software of other people. These are their licenses.',
    'The licenses of Electron and Chromium are in LICENSE.electron.txt and LICENSES.chromium.html.'
  ].join('\n')
  return `${[intro, ...sorted.map((notice) => noticeText(notice, sorted)), ...extra].join(rule)}\n`
}
