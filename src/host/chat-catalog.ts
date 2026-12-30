import { readdirSync, realpathSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { HiddenSkill } from '../shared/adapters'
import {
  MAX_CATALOG_FILES,
  pathProblem,
  replaceControlCharacters,
  type ChatCatalog,
  type ChatSkill,
  type FolderListing,
  type LeftOutSkill
} from '../shared/chat'
import { PROJECT_SKILL_DIRS, USER_SKILL_DIRS } from './agent-setup'
import { readSkillHeader } from './adapters/instructions'
import { containedPath, isMissingError } from './contained-file'
import { RUN_SKIP_DIRS } from './run-files'

/** What is directly in the folder at `path`, by name. `folder` is its path in the project. */
async function entriesOf(path: string, folder: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true })
  return entries
    .sort((left, right) => (left.name < right.name ? -1 : 1))
    .flatMap((entry) => {
      if (entry.isDirectory()) {
        return RUN_SKIP_DIRS.has(entry.name) ? [] : [`${folder}${entry.name}/`]
      }
      return entry.isFile() ? [`${folder}${entry.name}`] : []
    })
}

/** The files and folders of a project, nearest first, so a very large project still lists its top folders. */
async function projectFiles(root: string): Promise<Required<Pick<ChatCatalog, 'files' | 'partial' | 'unreadable'>>> {
  const files: string[] = []
  const partial: string[] = []
  const unreadable: string[] = []
  let level = ['']
  while (level.length > 0) {
    const next: string[] = []
    for (const folder of level) {
      const room = MAX_CATALOG_FILES - files.length
      if (room === 0) {
        partial.push(folder)
        continue
      }
      let entries: string[]
      try {
        entries = await entriesOf(join(root, folder), folder)
      } catch (error) {
        // A folder can be deleted during the read. The project itself should be there.
        if (folder === '' || !isMissingError(error)) {
          unreadable.push(folder)
        }
        continue
      }
      if (entries.length > room) {
        partial.push(folder)
      }
      for (const path of entries.slice(0, room)) {
        files.push(path)
        if (path.endsWith('/')) {
          next.push(path)
        }
      }
    }
    level = next
  }
  return { files, partial, unreadable }
}

/** The first `limit` entries of one folder of the project. A folder that is gone has none. */
export async function readProjectFolder(root: string, folder: string, limit: number): Promise<FolderListing> {
  try {
    const path = folder === '' ? root : containedPath(root, join(root, folder))
    if (path === null) {
      return { files: [], more: false, unreadable: true }
    }
    const entries = await entriesOf(path, folder)
    return { files: entries.slice(0, limit), more: entries.length > limit }
  } catch (error) {
    return { files: [], more: false, unreadable: folder === '' || !isMissingError(error) }
  }
}

/** The file is there, but a link leads to it from inside `root`. */
function leadsOutside(root: string, path: string): boolean {
  try {
    return containedPath(root, path) === null
  } catch {
    return false
  }
}

/**
 * A skill whose path cannot be put in a message, or that is a link out of `root`, goes to `leftOut`, so the window can
 * say why it is missing.
 */
function skillsIn(root: string, dirs: string[], absolute: boolean, leftOut: LeftOutSkill[]): ChatSkill[] {
  return dirs.flatMap((dir) => {
    let names: string[]
    try {
      names = readdirSync(join(root, dir)).sort()
    } catch {
      return []
    }
    return names.flatMap((folder) => {
      const relative = `${dir}/${folder}/SKILL.md`
      const header = readSkillHeader(root, relative)
      const path = absolute ? join(root, relative) : relative
      const shown = replaceControlCharacters(path, '\uFFFD')
      if (!header) {
        if (leadsOutside(root, join(root, relative))) {
          leftOut.push({
            // What the file says about itself is not read.
            name: replaceControlCharacters(folder, '\uFFFD'),
            reason: `The path ${shown} is a link that leads outside the folder ${replaceControlCharacters(root, '\uFFFD')}. Copy the skill into that folder to use it.`
          })
        }
        return []
      }
      if (pathProblem(path) !== null) {
        leftOut.push({
          name: header.name,
          reason: `The path ${shown} has a line break or another control character. Rename the folder to use the skill.`
        })
        return []
      }
      return [{ ...header, path }]
    })
  })
}

/** Every file of the skills with these names that an agent in `cwd` could load. */
export function hiddenSkillFiles(names: string[], cwd: string, home: string = homedir()): HiddenSkill[] {
  if (names.length === 0) {
    return []
  }
  const all = [...skillsIn(cwd, PROJECT_SKILL_DIRS, true, []), ...skillsIn(home, USER_SKILL_DIRS, true, [])]
  return all.flatMap(({ name, path }) => {
    try {
      return names.includes(name) ? [{ name, path: realpathSync(path) }] : []
    } catch {
      // The skill was removed in the meantime.
      return []
    }
  })
}

/** A skill of the project comes before a skill of the user with the same name. */
export async function readChatCatalog(root: string, home: string = homedir()): Promise<ChatCatalog> {
  const skills = new Map<string, ChatSkill>()
  const leftOut: LeftOutSkill[] = []
  for (const skill of [
    ...skillsIn(root, PROJECT_SKILL_DIRS, false, leftOut),
    ...skillsIn(home, USER_SKILL_DIRS, true, leftOut)
  ]) {
    if (!skills.has(skill.name)) {
      skills.set(skill.name, skill)
    }
  }
  return { ...(await projectFiles(root)), skills: [...skills.values()], leftOut }
}
