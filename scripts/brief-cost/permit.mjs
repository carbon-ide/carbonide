// Answers the permission requests of a measured agent in the place of the user. An agent may read, save drafts in the
// temporary folder and run the brief script. Everything else is denied, and the report counts how often.
import { existsSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

const READS = new Set(
  ['cat', 'cut', 'diff', 'echo', 'false', 'grep', 'head', 'jq', 'ls', 'nl', 'pwd', 'stat', 'tail', 'tr', 'true', 'wc']
)
const GIT_READS = new Set(['diff', 'log', 'ls-files', 'rev-parse', 'show', 'status'])
const SCRIPT = '.carbon/skills/update/scripts/briefs.mjs'
/** More than an agent needs in one line. Each one doubles the folders that a command can run in. */
const MAX_FOLDERS = 16

export const DENIED =
  'Only reading, the brief script, and drafts in the temporary folder are allowed here. Write the draft with your file tool.'

/** Where a path leads when links are followed, also for a file that is not there yet. */
function real(path) {
  try {
    return realpathSync(path)
  } catch {
    const up = dirname(path)
    return up === path ? path : join(real(up), basename(path))
  }
}

/** The place of a path as the system finds it. After a link, `..` is the folder above the one that the link leads to. */
const follow = (folder, path) =>
  path.split('/').reduce((place, part) => real(resolve(place, part || '.')), path.startsWith('/') ? resolve('/') : folder)

function isInside(folder, path) {
  const way = relative(real(folder), real(path))
  return way === '' || (!/^\.\.(?:[\\/]|$)/.test(way) && !isAbsolute(way))
}

/** An agent often takes `/tmp`, also when the system names another folder. */
const DRAFT_FOLDERS = [tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp'])]
const isTemporary = (path) => DRAFT_FOLDERS.some((folder) => isInside(folder, path))

/** The projects and their copies are in the temporary folder too, and nobody may write there. */
const isDraftPlace = (path, closed) => isTemporary(path) && !isInside(closed, path)

/** Another name can change what other commands do, such as PATH and HOME. In zsh, `path` is PATH. */
const isOwnName = (name = '') => /^(?!\w*path$)(?:[a-z]\w*|[A-Z])$/.test(name)
const mayUse = (name) => isOwnName(name) || name === 'TMPDIR' || name === 'PWD'

/**
 * Reads a line as the shell does. Gives its simple commands with their words and the files they write to, and the lines
 * in each `$(…)`. Null when the line has anything else. A word is `isOpen` when a variable, a `$(…)` or a pattern at its
 * start can turn it into any text, also into an option.
 */
function readCommand(text) {
  let at = 0
  const take = (pattern) => {
    pattern.lastIndex = at
    const found = pattern.exec(text)
    at += found ? found[0].length : 0
    return found
  }

  /** What `$` starts, in quotes or not. */
  function readVariable(inner) {
    if (take(/\$\(/y)) {
      const commands = readLine(true)
      if (!commands) {
        return null
      }
      inner.push(commands)
      return '$_'
    }
    // zsh calculates `$name[…]` and changes `$name:F…`, and that can run a command.
    const found = take(/\$(?:(\w+)(?![\w[]|:[A-Za-z&])|\{(\w+)\})/y)
    return found && mayUse(found[1] ?? found[2]) ? `$${found[1] ?? found[2]}` : null
  }

  function readWord(inner) {
    const word = { text: '', isOpen: false, hasPattern: false }
    const addVariable = () => {
      const variable = readVariable(inner)
      word.text += variable ?? ''
      word.isOpen = true
      return variable !== null
    }
    for (const start = at; ; ) {
      const plain = take(/[^\s"'`$\\;|&<>(){}]+/y)
      const single = plain ? null : take(/'([^']*)'/y)
      if (plain) {
        if (at - plain[0].length === start && plain[0].startsWith('#')) {
          // A comment, where quotes mean nothing.
          return null
        }
        word.isOpen ||= word.text === '' && /^[*?[]/.test(plain[0])
        word.hasPattern ||= /[*?[]/.test(plain[0])
        word.text += plain[0]
      } else if (single) {
        word.text += single[1]
      } else if (take(/"/y)) {
        while (!take(/"/y)) {
          const part = take(/(?:[^"$`\\]|\\[^\n])+/y)
          if (part) {
            word.text += part[0].replace(/\\(["\\$`])/g, '$1')
          } else if (text[at] !== '$' || !addVariable()) {
            return null
          }
        }
      } else if (text[at] === '$') {
        if (!addVariable()) {
          return null
        }
      } else {
        const escaped = take(/\\([()[\] ])/y)
        if (!escaped) {
          return at > start ? word : null
        }
        word.text += escaped[1]
      }
    }
  }

  /** What `cat <<'EOF'` writes is only text when its marker is in quotes. It starts after the end of the line. */
  function skipHeredocs(heredocs) {
    for (const { marker, hasTabs } of heredocs.splice(0)) {
      for (let line = null; line !== marker; ) {
        if (at >= text.length) {
          return false
        }
        const [whole] = take(/[^\n]*\n?/y)
        line = whole.replace(/\n$/, '')
        line = hasTabs ? line.replace(/^\t+/, '') : line
      }
      // The end of the last line also ends the command before it.
    }
    return true
  }

  function readLine(isInner) {
    const commands = [{ words: [], writes: [], inner: [] }]
    const heredocs = []
    for (;;) {
      take(/[ \t]+/y)
      if (at >= text.length) {
        return isInner || heredocs.length > 0 ? null : commands
      }
      if (isInner && take(/\)/y)) {
        return commands
      }
      const command = commands.at(-1)
      const before = at
      const heredoc = take(/<<(-?)[ \t]*(['"])(\w+)\2(?=[\s;|&>)]|$)/y)
      if (heredoc) {
        if (isInner) {
          // In `$(…)`, bash also ends the text at `EOF)`.
          return null
        }
        heredocs.push({ marker: heredoc[3], hasTabs: heredoc[1] === '-' })
        continue
      }
      const end = take(/\n|&&|\|\||[;|]/y)
      if (end) {
        if (end[0] === '\n' && !skipHeredocs(heredocs)) {
          return null
        }
        commands.push({ words: [], writes: [], inner: [] })
        continue
      }
      const redirect = take(/\d?>>?(&\d(?=[\s;|&)]|$))?[ \t]*/y)
      const word = redirect?.[1] ? null : readWord(command.inner)
      if (!redirect?.[1] && !word) {
        return null
      }
      if (heredocs.length > 0 && text.slice(before, at).includes('\n')) {
        // The text of the heredoc starts in the middle of this word.
        return null
      }
      if (word) {
        command[redirect ? 'writes' : 'words'].push(word)
      }
    }
  }

  const commands = readLine(false)
  const clean = (list) =>
    list
      .filter(({ words, writes }) => words.length + writes.length > 0)
      .map((command) => ({ ...command, inner: command.inner.map(clean) }))
  return commands && clean(commands)
}

/** Every folder that a command of the line can run in, because a `cd` can fail. Null when that is not known. */
function foldersOf(commands, folders) {
  let all = folders
  let isRepeated = false
  for (const { words } of commands) {
    const [name, ...args] = words[0]?.text === 'do' ? words.slice(1) : words
    isRepeated ||= ['for', 'while'].includes(name?.text)
    if (name?.text === 'cd') {
      const [target] = args
      if (isRepeated || args.length !== 1 || target.isOpen || target.hasPattern || /^[-~]/.test(target.text)) {
        return null
      }
      all = [...new Set([...all, ...all.map((folder) => resolve(folder, target.text))])]
    }
  }
  return all.length > MAX_FOLDERS ? null : all
}

function allowsCommands(commands, { folders: before, project, closed }) {
  const folders = foldersOf(commands, before)
  const mayRead = (path) => isInside(project, path) || isTemporary(path)
  if (commands.length === 0 || !folders?.every(mayRead)) {
    return false
  }
  const isScript = ({ text }) => folders.every((folder) => follow(folder, text) === real(join(project, SCRIPT)))
  const isDraft = ({ text, isOpen, hasPattern }) =>
    !isOpen && !hasPattern && !text.startsWith('~') && folders.every((folder) => isDraftPlace(follow(folder, text), closed))

  /** A word that names something outside of the project and the temporary folder. */
  function leadsOut({ text }) {
    const path = text.replace(/^(?:-[^=/~.]*=?|\w+=)/, '')
    if (path.startsWith('~')) {
      return !/^~(?:\/|$)/.test(path) || !mayRead(join(homedir(), path.slice(1)))
    }
    const [known] = path.split(/[*?[$]/, 1)
    const start = known === path ? path : known.slice(0, known.lastIndexOf('/') + 1)
    const goesUp = /(?:^|\/)\.\.(?:\/|$)/.test(path)
    return folders.some((folder) => {
      const target = follow(folder, goesUp ? path : start)
      // A text such as `/api` can also be what a command looks for.
      return path !== '/dev/null' && !mayRead(target) && (goesUp || existsSync(target))
    })
  }

  return commands.every(({ words, writes, inner }) => {
    const isLoopPart = words[0]?.text === 'do'
    const [first, ...args] = isLoopPart ? words.slice(1) : words
    const name = first?.text ?? ''
    const texts = args.map(({ text }) => text)
    if (
      !inner.every((list) => allowsCommands(list, { folders, project, closed })) ||
      // In zsh, `>! file` writes to `file`.
      !writes.every((word) => word.text === '/dev/null' || (!word.text.startsWith('!') && isDraft(word)))
    ) {
      return false
    }
    if (name === '') {
      return isLoopPart
    }
    if (/^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh$/.test(name)) {
      // Codex wraps each command in a shell. The outer shell must not change the text first.
      const line = commands.length === 1 && args.length === 2 && /^-l?c$/.test(texts[0]) && !args[1].isOpen ? readCommand(texts[1].trim()) : null
      return line !== null && allowsCommands(line, { folders, project, closed })
    }
    const areSeparators = name === 'tr' || name === 'cut'
    if (words.some((word) => leadsOut(word) && !(areSeparators && /^(?:-d)?\/$/.test(word.text)))) {
      return false
    }
    if (name === 'for') {
      return isOwnName(texts[0]) && texts[1] === 'in'
    }
    if (name === 'while') {
      return texts[0] === 'read' && texts.slice(1).every((text) => text === '-r' || isOwnName(text))
    }
    const variable = /^(\w+)=/.exec(name)
    if (name === 'done' || variable) {
      return args.length === 0 && (!variable || isOwnName(variable[1]))
    }
    if (name === 'cd' || READS.has(name)) {
      return true
    }
    if (name === 'printf') {
      // `-v` names a variable. zsh also calculates numbers, and that can run a command.
      // A pattern can also become the name of a file with `%d` in it.
      return args.length > 0 && !args[0].isOpen && !args[0].hasPattern && !texts[0].startsWith('-') && !texts[0].replace(/%%|%-?\d*[sbq]/g, '').includes('%')
    }
    // The checks below look at the words, so they have to be the ones that the command gets.
    // A pattern after `-` can become an option, because the agent can create a file with that name.
    if (words.some(({ text, isOpen, hasPattern }) => isOpen || (hasPattern && text.startsWith('-')))) {
      return false
    }
    if (name === 'test') {
      // zsh also calculates the numbers of `-t` and of comparisons such as `-eq`.
      return !texts.some((text) => /^-(?:[vt]|eq|ne|[lg][te])$/.test(text) || /[$`]/.test(text))
    }
    if (name === 'file') {
      // It can save a compiled list of file types.
      return !texts.some((text) => /^-(?:\w*C|-c)/.test(text))
    }
    if (name === 'mktemp') {
      return args.every((word) => /^-[dqu]+$/.test(word.text) || (!word.text.startsWith('-') && isDraft(word)))
    }
    if (name === 'xargs') {
      const [program, ...rest] = texts[0] === '-0' ? args.slice(1) : args
      // It adds names of files, which only the brief script and plain reading take without harm.
      return program?.text === 'node'
        ? rest.length > 1 && isScript(rest[0]) && rest[1].text === 'status'
        : ['cat', 'head', 'tail', 'wc', 'grep'].includes(program?.text)
    }
    if (name === 'node') {
      return args.length > 0 && isScript(args[0])
    }
    if (name === 'git') {
      // The settings of another repository can name a program to run.
      return folders.every((folder) => real(folder) === real(project)) && GIT_READS.has(texts[0]) && !texts.some((text) => /^--(?:ou|ext)/.test(text))
    }
    if (name === 'find') {
      return !texts.some((text) => /^-(?:delete|exec|ok|fprint|fls)/.test(text))
    }
    if (name === 'rg') {
      return !texts.some((text) => /^--(?:pre|hostname-bin)/.test(text))
    }
    if (name === 'sed') {
      return texts[0] === '-n' && /^[\d,$p;]+$/.test(texts[1] ?? '') && !texts.slice(2).some((text) => text.startsWith('-'))
    }
    if (name === 'mkdir' || name === 'rm') {
      const paths = args.filter(({ text }) => !text.startsWith('-'))
      const holdsOthers = ({ text }) => folders.some((folder) => [...DRAFT_FOLDERS, closed].some((top) => isInside(follow(folder, text), top)))
      return paths.length > 0 && paths.every((path) => isDraft(path) && !holdsOthers(path))
    }
    // GNU also takes the start of a long option.
    return name === 'sort' && !texts.some((text) => /^(?:-\w*o|--o|--co)/.test(text))
  })
}

/** `folder` is the copy of the project that the agent works in, and `closed` holds everything of this measurement. */
export function permits({ tool, subject }, folder, closed = folder) {
  // Without a subject, the request does not show all of what it is for.
  if (!subject || subject.grant) {
    return false
  }
  const { kind, text, rest } = subject
  if (kind === 'command') {
    // Cursor says only here where the command runs.
    const place = subject.folder ?? (tool === 'Shell' ? /^in (.+)$/s.exec(rest)?.[1] : null) ?? folder
    const commands = readCommand(text.trim())
    return commands !== null && allowsCommands(commands, { folders: [resolve(folder, place)], project: folder, closed })
  }
  if (kind === 'read' || kind === 'edit') {
    return text
      .split('\n')
      .map((path) => follow(folder, path))
      .every((path) => isDraftPlace(path, closed) || (kind === 'read' && isInside(folder, path)))
  }
  return false
}
