/** Reads what a packaged app holds, and says what must not be in it. */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import asar from '@electron/asar'
import { SAMPLE_FOLDER } from './config.mjs'

/** The folder of a package, or of a tool, that belongs to Anthropic, OpenAI or Cursor. */
const AGENT_PACKAGE = /(?:^|\/)node_modules\/(?:@anthropic-ai|@cursor|@openai|@anysphere|openai|anthropic|cursor|codex)(?:\/|$)/
const AGENT_PROGRAM = /^(?:claude|codex|cursor|cursor-agent|cursor-sandbox|cursorsandbox|rg)(?:\.exe)?$/i
const AGENT_VENDOR = /anthropic|openai|anysphere|cursor\.(?:com|sh)/i
/**
 * The protocol package that connects Carbonide to MCP servers. Anthropic wrote it, but it is no agent, and its MIT license
 * allows handing it out.
 */
export const PROTOCOL_PACKAGE = '@modelcontextprotocol/sdk'

/** Text that the packages of the agents have, also once they are bundled and minified, and that Carbonide never has. */
export const AGENT_MARKS = [
  '(c) Anthropic PBC',
  'CLAUDE_AGENT_SDK_VERSION',
  'api.anthropic.com',
  'api.openai.com',
  'aiserver.v1',
  'api2.cursor.sh',
  'anysphere'
]

/** Besides these, only the sample project and packages are in the archive. */
const OWN_FILES = [/^package\.json$/, /^out\/(?:main|preload|renderer)\//, /^resources\/icon\.png$/]
const OTHER_FOLDERS = [`${SAMPLE_FOLDER}/`, 'node_modules/']
const TEST_FILE = /\.(?:test|spec|fixtures?)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\//

const ELF = { 62: 'x64', 183: 'arm64', 3: 'ia32', 40: 'arm' }
const PE = { 0x8664: 'x64', 0xaa64: 'arm64', 0x14c: 'ia32' }
const MACH = { 0x01000007: 'x64', 0x0100000c: 'arm64' }

/** The system and processor of a program or library, or null for any other file. */
export function machineOf(data) {
  if (data.length < 64) {
    return null
  }
  if (data.readUInt32BE(0) === 0x7f454c46) {
    return { platform: 'linux', arch: ELF[data.readUInt16LE(18)] ?? 'other' }
  }
  if (data.readUInt32LE(0) === 0xfeedfacf) {
    return { platform: 'darwin', arch: MACH[data.readUInt32LE(4)] ?? 'other' }
  }
  if (data.readUInt32BE(0) === 0xcafebabe) {
    return { platform: 'darwin', arch: 'several' }
  }
  if (data.toString('latin1', 0, 2) === 'MZ') {
    const at = data.readUInt32LE(0x3c)
    if (at + 6 <= data.length && data.toString('latin1', at, at + 4) === 'PE\0\0') {
      return { platform: 'win32', arch: PE[data.readUInt16LE(at + 4)] ?? 'other' }
    }
  }
  return null
}

function walkDisk(folder, visit) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) {
      walkDisk(path, visit)
    } else if (entry.isFile()) {
      visit(path)
    }
  }
}

function walkArchive(files, folder, visit) {
  for (const [name, entry] of Object.entries(files)) {
    const path = folder ? `${folder}/${name}` : name
    if (entry.files) {
      walkArchive(entry.files, path, visit)
    } else if (!('link' in entry)) {
      visit(path, entry)
    }
  }
}

/**
 * Every file of a packaged app. `inApp` is the path in `app.asar`, also for a file that is unpacked next to it, and null
 * for the files of Electron.
 */
export function readApp(appFolder, resourcesFolder) {
  const archive = join(resourcesFolder, 'app.asar')
  const unpacked = `${archive}.unpacked${sep}`
  const files = []
  asar.uncache(archive)
  walkArchive(asar.getRawHeader(archive).header.files, '', (path, { size, unpacked: isUnpacked }) => {
    if (!isUnpacked) {
      files.push({ path: `app.asar/${path}`, inApp: path, size, read: () => asar.extractFile(archive, path.split('/').join(sep)) })
    }
  })
  walkDisk(appFolder, (file) => {
    if (file === archive) {
      return
    }
    const { size, mode } = statSync(file)
    files.push({
      path: relative(appFolder, file).split(sep).join('/'),
      inApp: file.startsWith(unpacked) ? file.slice(unpacked.length).split(sep).join('/') : null,
      size,
      mode,
      isUnpacked: file.startsWith(unpacked),
      read: () => readFileSync(file)
    })
  })
  return files
}

/** The folders of the packages in the app, such as `node_modules/a/node_modules/b`. */
export function packageFolders(files) {
  const found = files.flatMap(({ inApp }) => /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?=\/package\.json$)/.exec(inApp ?? '')?.[0] ?? [])
  return [...new Set(found)].sort()
}

function vendorOf(text) {
  const { author, homepage, repository, publisher } = JSON.parse(text)
  return AGENT_VENDOR.exec(JSON.stringify([author, homepage, repository, publisher]))?.[0] ?? null
}

/** What belongs to Anthropic, OpenAI or Cursor. `bundled` are the package folders whose code went into `out/`. */
export function agentProblems(files, bundled = []) {
  const problems = bundled
    .filter((folder) => AGENT_PACKAGE.test(`${folder}/`))
    .map((folder) => `Code of ${folder} is bundled into out/.`)
  const packages = new Set(packageFolders(files).map((folder) => `${folder}/package.json`))
  for (const { path, inApp, read } of files) {
    if (AGENT_PACKAGE.test(path)) {
      problems.push(`${path} belongs to an agent.`)
      continue
    }
    if (AGENT_PROGRAM.test(basename(path))) {
      problems.push(`${path} is a program of an agent.`)
      continue
    }
    if (packages.has(inApp) && inApp !== `node_modules/${PROTOCOL_PACKAGE}/package.json`) {
      const vendor = vendorOf(read().toString('utf8'))
      if (vendor) {
        problems.push(`${path} names ${vendor} as its author or home.`)
      }
    }
    if (inApp !== null && /\.(?:[cm]?js|html|json)$/.test(path)) {
      const text = read().toString('utf8')
      const mark = AGENT_MARKS.find((entry) => text.includes(entry))
      if (mark) {
        problems.push(`${path} has code of an agent, because it contains "${mark}".`)
      }
    }
  }
  return problems
}

/** Programs, libraries and packages that are for another computer, and a terminal that could not start. */
export function machineProblems(files, { platform, arch }) {
  const problems = []
  for (const { path, size, read } of files) {
    // Reading the whole archive for this would take long, and no script starts like a program.
    const machine = size < 64 || /\.(?:[cm]?js|json|css|html|txt|md|map|woff2?|ttf|pak|dat|bin|png|tsx?)$/.test(path) ? null : machineOf(read())
    // A file for several processors is one file of macOS that also runs on this one.
    if (machine && (machine.platform !== platform || (machine.arch !== arch && machine.arch !== 'several'))) {
      problems.push(`${path} is for ${machine.platform} ${machine.arch}, not for ${platform} ${arch}.`)
    }
  }
  const terminal = `node_modules/@lydell/node-pty-${platform}-${arch}`
  const foreign = packageFolders(files).filter((folder) => /-(?:darwin|linux|win32)-/.test(folder) && folder !== terminal)
  problems.push(...foreign.map((folder) => `${folder} is for another computer.`))
  const native = files.filter(({ inApp }) => inApp?.startsWith(`${terminal}/`) && /(?:\.node|\.exe|\.dll|\/spawn-helper)$/.test(inApp))
  if (!native.some(({ inApp }) => inApp.endsWith('.node'))) {
    problems.push(`The terminal is missing its native part, ${terminal}.`)
  }
  for (const { path, isUnpacked, mode } of native) {
    if (!isUnpacked) {
      problems.push(`${path} is packed, so the system cannot load it.`)
    } else if (platform !== 'win32' && path.endsWith('/spawn-helper') && (mode & 0o111) !== 0o111) {
      problems.push(`${path} may not be executed.`)
    }
  }
  return problems
}

/** Files that the app needs and does not have, and files that nobody needs in a download. */
export function fileProblems(files, needed) {
  const inside = new Set(files.flatMap(({ inApp }) => inApp ?? []))
  return [
    ...needed.filter((path) => !inside.has(path)).map((path) => `${path} is missing.`),
    ...[...inside]
      .filter((path) => TEST_FILE.test(path) || !(OTHER_FOLDERS.some((folder) => path.startsWith(folder)) || OWN_FILES.some((own) => own.test(path))))
      .map((path) => `${path} does not belong into a download.`)
  ]
}

/** The largest parts of the app, as `[name, bytes]`. */
export function largestParts(files, count = 8) {
  const sizes = new Map()
  for (const { path, inApp, size } of files) {
    const name =
      inApp === null
        ? path
        : (/^node_modules\/(?:@[^/]+\/)?[^/]+/.exec(inApp)?.[0] ?? inApp.split('/').slice(0, 2).join('/'))
    sizes.set(name, (sizes.get(name) ?? 0) + size)
  }
  return [...sizes].sort((left, right) => right[1] - left[1]).slice(0, count)
}
