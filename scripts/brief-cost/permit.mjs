// Answers the permission requests of a measured agent in the place of the user. An agent may read, save drafts in the
// temporary folder and run the brief script. Everything else is denied, and the report counts how often.
import { tmpdir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'

const READS = new Set(
  ['cat', 'cd', 'cut', 'diff', 'echo', 'false', 'file', 'grep', 'head', 'jq', 'ls', 'mktemp', 'nl', 'printf', 'pwd', 'sort', 'stat', 'tail', 'test', 'tr', 'true', 'wc']
)
const GIT_READS = new Set(['diff', 'log', 'ls-files', 'rev-parse', 'show', 'status'])
const SCRIPT = /(?:^|\/)\.carbon\/skills\/update\/scripts\/briefs\.mjs$/

export const DENIED =
  'Only reading, the brief script, and drafts in the temporary folder are allowed here. Write the draft with your file tool.'

function isInside(folder, path) {
  const way = relative(folder, path)
  return way === '' || (!way.startsWith('..') && !isAbsolute(way))
}

/** The projects and their copies are in the temporary folder too, and nobody may write there. */
function isDraftPlace(path, closed) {
  return isInside(tmpdir(), path) && !isInside(closed, path)
}

/** The simple commands of a line with their words and the files they write to. Null when the line is not that simple. */
export function readCommand(text) {
  // What `cat <<'EOF'` writes is only text when its end is in quotes.
  const plain = text.replace(/<<-?\s*(['"])(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s*(?:\n|$))/g, '$3')
  const commands = [{ words: [], writes: [] }]
  const tokens =
    /[ \t]*(?:(\n|&&|\|\||[;|])|(\d?>>?)(?:&(\d)|[ \t]*((?:"[^"$`\\]*"|'[^']*'|[^\s"'`$\\;|&<>()])+))|((?:"[^"$`\\]*"|'[^']*'|[^\s"'`$\\;|&<>(){}])+))/y
  const unquote = (word) => word.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single)
  const line = plain.trim()
  while (tokens.lastIndex < line.length) {
    const found = tokens.exec(line)
    if (!found) {
      return null
    }
    const [, end, redirect, descriptor, target, word] = found
    if (end) {
      commands.push({ words: [], writes: [] })
    } else if (redirect) {
      if (descriptor === undefined) {
        commands.at(-1).writes.push(unquote(target))
      }
    } else {
      commands.at(-1).words.push(unquote(word))
    }
  }
  return commands.filter(({ words, writes }) => words.length + writes.length > 0)
}

function allowsCommand(text, folder, closed) {
  const commands = readCommand(text)
  const isTemporary = (path) => isDraftPlace(resolve(folder, path), closed)
  return (
    commands !== null &&
    commands.length > 0 &&
    commands.every(({ words: [name = '', ...args], writes }) => {
      if (!writes.every((path) => path === '/dev/null' || isTemporary(path))) {
        return false
      }
      if (/(?:^|\/)(?:ba|z)?sh$/.test(name)) {
        // Codex wraps each command in a shell.
        return /^-l?c$/.test(args[0] ?? '') && args.length === 2 && allowsCommand(args[1], folder, closed)
      }
      if (name === 'node') {
        return SCRIPT.test(args[0] ?? '') && isInside(folder, resolve(folder, args[0]))
      }
      if (name === 'git') {
        return GIT_READS.has(args[0]) && !args.some((arg) => arg.startsWith('--output') || arg === '--ext-diff')
      }
      if (name === 'find') {
        return !args.some((arg) => /^-(?:delete|exec|ok|fprint|fls)/.test(arg))
      }
      if (name === 'rg') {
        return !args.some((arg) => arg.startsWith('--pre'))
      }
      if (name === 'sed') {
        return args[0] === '-n' && /^[\d,$p;]+$/.test(args[1] ?? '') && !args.slice(2).some((arg) => arg.startsWith('-'))
      }
      if (name === 'mkdir' || name === 'rm') {
        const paths = args.filter((arg) => !arg.startsWith('-'))
        return paths.length > 0 && paths.every((path) => isTemporary(path) && resolve(folder, path) !== resolve(tmpdir()))
      }
      return READS.has(name) && !(name === 'sort' && args.some((arg) => /^(?:-\w*o|--output)/.test(arg)))
    })
  )
}

/** `folder` is the copy of the project that the agent works in, and `closed` holds everything of this measurement. */
export function permits({ tool, detail, subject }, folder, closed = folder) {
  const [firstLine = ''] = (detail ?? '').split('\n')
  const { kind, text, grant } = subject ?? { kind: /^(?:Bash|Shell|Run)$/.test(tool) ? 'command' : null, text: firstLine }
  if (grant) {
    return false
  }
  if (kind === 'command') {
    return allowsCommand(text, subject?.folder ?? folder, closed)
  }
  if (kind === 'read' || kind === 'edit') {
    return text
      .split('\n')
      .map((path) => resolve(folder, path))
      .every((path) => isDraftPlace(path, closed) || (kind === 'read' && isInside(folder, path)))
  }
  return false
}
