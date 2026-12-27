import { readdirSync, type Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_CATALOG_FILES,
  pathProblem,
  replaceControlCharacters,
  type ChatCatalog,
  type ChatSkill,
  type LeftOutSkill
} from '../shared/chat'
import { PROJECT_SKILL_DIRS, USER_SKILL_DIRS } from './agent-setup'
import { readSkillHeader } from './adapters/instructions'
import { containedPath, isMissingError } from './contained-file'
import { RUN_SKIP_DIRS } from './run-files'

/** The files and folders of a project, nearest first, so a very large project still lists its top folders. */
async function projectFiles(root: string): Promise<Required<Pick<ChatCatalog, 'files' | 'full' | 'unreadable'>>> {
  const found: string[] = []
  const unreadable: string[] = []
  let level = ['']
  while (level.length > 0 && found.length < MAX_CATALOG_FILES) {
    const next: string[] = []
    for (const folder of level) {
      let entries: Dirent[]
      try {
        entries = await readdir(join(root, folder), { withFileTypes: true })
      } catch (error) {
        // A folder can be deleted during the read. The project itself should be there.
        if (folder === '' || !isMissingError(error)) {
          unreadable.push(folder)
        }
        continue
      }
      for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : 1))) {
        if (entry.isDirectory() && !RUN_SKIP_DIRS.has(entry.name)) {
          found.push(`${folder}${entry.name}/`)
          next.push(`${folder}${entry.name}/`)
        } else if (entry.isFile()) {
          found.push(`${folder}${entry.name}`)
        }
      }
      if (found.length >= MAX_CATALOG_FILES) {
        break
      }
    }
    level = next
  }
  return { files: found.slice(0, MAX_CATALOG_FILES), full: found.length >= MAX_CATALOG_FILES, unreadable }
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
