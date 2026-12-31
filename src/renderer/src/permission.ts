import type { AdapterEvent } from '../../shared/adapters'
import { fileName } from './threads/model'

export type PermissionAsk = Extract<AdapterEvent, { type: 'permission' }>

const TITLES = {
  command: 'Allow this command?',
  edit: 'Allow this edit?',
  delete: 'Allow this deletion?',
  read: 'Allow reading this file?'
}

export function permissionTitle({ subject, delegate }: PermissionAsk): string {
  return subject ? TITLES[subject.kind] : delegate ? 'Allow a child thread?' : 'Allow this request?'
}

/**
 * One package manager that adds or removes packages by name, with only options that do not change where it does that.
 * Anything else in the command, such as a second command, is not known. A `/` is only part of a scope, because
 * `someone/repo` is a GitHub repository.
 */
const PACKAGES =
  /^(?:npm|pnpm|yarn|bun) (?:install|i|add|remove|rm|uninstall|un)(?: (?:-D|-E|-O|-S|--save|--save-dev|--save-exact|--save-optional|--dev|--exact|--optional))*(?: (?:@[a-z\d][\w.~-]*\/)?[a-z\d][\w.~-]*(?:@[\w.^~-]+)?)+$/i

/** What an allowed request changes, as far as Carbonide can tell. */
export function permissionEffect({ subject, delegate }: PermissionAsk): string {
  if (delegate) {
    return 'Starts an agent in an isolated copy of its own'
  }
  if (!subject) {
    return 'Carbonide cannot tell what this changes'
  }
  if (subject.kind === 'command') {
    return PACKAGES.test(subject.text.trim())
      ? 'Changes package.json and the installed packages, and can run their scripts'
      : 'Carbonide cannot tell what this command changes'
  }
  if (subject.kind === 'read') {
    return 'Changes no files'
  }
  const paths = subject.text.split('\n')
  const what = paths.length > 1 ? `${paths.length} files` : fileName(subject.text)
  return `${subject.kind === 'delete' ? 'Deletes' : 'Changes'} ${what}`
}

/**
 * What names a request that Always allow can cover, so that only the very same request matches. Null when the request
 * does not say exactly what it is for, or does not show all of it. The command, the extra access, and the folder
 * count on their own too, because `detail` is one text, in which the reason of the agent can look like a part of them.
 */
export function permissionKey({ tool, detail, subject, delegate, app }: PermissionAsk): string | null {
  return subject && !subject.cut && !delegate && !app
    ? JSON.stringify([tool, detail, subject.text, subject.grant, subject.folder])
    : null
}
