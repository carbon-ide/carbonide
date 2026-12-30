import { readdirSync, realpathSync, type Dirent } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import type { HiddenSkill, InstructionFile } from '../../shared/adapters'
import { containedPath, readContainedFile } from '../contained-file'
import { skillHeader, type SkillHeader } from './skill-header'

const ROOT_FILES = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md', 'AGENT.md'] as const
const RULE_DIRS = ['.claude/rules', '.cursor/rules'] as const
/** Carbonide's own skills. No vendor looks in this folder, so the session is told where they are. */
const INITIALIZE_FILE = '.carbon/skills/initialize/SKILL.md'
const UPDATE_FILE = '.carbon/skills/update/SKILL.md'
const SKILL_FILES = [INITIALIZE_FILE, UPDATE_FILE] as const
const MAX_FILE_BYTES = 256_000
const MAX_FILES = 32

/** Reads a small file, or returns null when it is missing, empty, too large, or resolves outside `root`. */
export function readBoundedFile(root: string, absolutePath: string): InstructionFile | null {
  const path = relative(root, absolutePath).replace(/\\/g, '/')
  if (!path || path === '..' || path.startsWith('../')) {
    return null
  }
  const read = readContainedFile(root, absolutePath, { maxBytes: MAX_FILE_BYTES })
  return read.status === 'ok' && read.text ? { path, text: read.text } : null
}

function collectRuleFiles(root: string, relativeDir: string, budget: number): InstructionFile[] {
  if (budget <= 0) {
    return []
  }

  const absoluteDir = join(root, relativeDir)
  try {
    if (!containedPath(root, absoluteDir)) {
      return []
    }
  } catch {
    return []
  }

  let entries: Dirent[]
  try {
    entries = readdirSync(absoluteDir, { withFileTypes: true })
  } catch {
    return []
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : 1))

  const files: InstructionFile[] = []
  for (const { name } of entries.filter((entry) => !entry.isDirectory())) {
    if (files.length >= budget) {
      break
    }
    if (!name.endsWith('.md') && !name.endsWith('.mdc')) {
      continue
    }
    const loaded = readBoundedFile(root, join(absoluteDir, name))
    if (loaded) {
      files.push(loaded)
    }
  }
  // A linked folder does not count as a directory here, so a link back to a parent cannot loop.
  for (const { name } of entries.filter((entry) => entry.isDirectory())) {
    files.push(...collectRuleFiles(root, join(relativeDir, name), budget - files.length))
  }
  return files
}

/** What the skill file at `path` says about itself, or null when there is no such file. */
export function readSkillHeader(root: string, path: string): SkillHeader | null {
  const file = readBoundedFile(root, join(root, path))
  return file && skillHeader(file.text, basename(dirname(path)))
}

/**
 * Says when to use a skill and where it is. The agent reads the full text only when it needs it. A hidden skill is named
 * as turned off, because `AGENTS.md` and the rule file that Carbonide adds to a project still send every agent to it.
 * `initialize` takes its rules and its script from `update`, so while it is on, it may still read that file.
 */
function loadSkillPointer(root: string, path: string, hiddenSkills: HiddenSkill[]): InstructionFile | null {
  const header = readSkillHeader(root, path)
  if (!header) {
    return null
  }
  if (isHidden(join(root, path), hiddenSkills)) {
    const off = `The user turned the skill "${header.name}" off.`
    const initialize = path === UPDATE_FILE ? readSkillHeader(root, INITIALIZE_FILE) : null
    if (initialize && !isHidden(join(root, INITIALIZE_FILE), hiddenSkills)) {
      const text = `${off} Do not use it, also when another instruction file tells you to. Read ${path} only while you use the skill "${initialize.name}", which needs its rules and its script.`
      return { path, text }
    }
    return { path, text: `${off} Do not read or follow ${path}, also when another instruction file tells you to.` }
  }
  const title = `Skill "${header.name}"${header.description ? `: ${header.description}` : '.'}`
  return { path, text: `${title}\nRead ${path} before you use this skill.` }
}

export function isSkillPointer(file: InstructionFile): boolean {
  return (SKILL_FILES as readonly string[]).includes(file.path)
}

function isHidden(file: string, hidden: HiddenSkill[]): boolean {
  if (hidden.length === 0) {
    return false
  }
  try {
    const real = realpathSync(file)
    return hidden.some(({ path }) => path === real)
  } catch {
    // The file is gone, so the session must not be sent there.
    return true
  }
}

/** The session is told not to use those of Carbonide's skills that are in `hiddenSkills`. */
export function loadProjectInstructions(cwd: string, hiddenSkills: HiddenSkill[] = []): InstructionFile[] {
  const files: InstructionFile[] = []
  for (const name of ROOT_FILES) {
    if (files.length >= MAX_FILES) {
      break
    }
    const loaded = readBoundedFile(cwd, join(cwd, name))
    if (loaded) {
      files.push(loaded)
    }
  }
  for (const path of SKILL_FILES) {
    const skill = loadSkillPointer(cwd, path, hiddenSkills)
    if (skill) {
      files.push(skill)
    }
  }
  for (const dir of RULE_DIRS) {
    if (files.length >= MAX_FILES) {
      break
    }
    files.push(...collectRuleFiles(cwd, dir, MAX_FILES - files.length))
  }
  return files
}
