// Turns the measured times into the tables. It hides nothing: a step that was not reached is in the table too, and a
// repeat that could not begin is named below.

export const CASES = {
  first: 'First open',
  second: 'Second open',
  running: 'App already running'
}
const MEASURES = { window: 'Window', files: 'Files usable', understood: 'Project understood' }
const TIMES_NEEDED = 5

const seconds = (ms) => (ms / 1000).toFixed(2)
const bySize = (values) => [...values].sort((left, right) => left - right)

export function median(values) {
  const sorted = bySize(values)
  const half = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
}

/** The median and the range. `show` turns a number into text. */
export function summary(values, unit, show = String) {
  const reached = bySize(values.filter((value) => value !== null))
  const missed = values.length - reached.length
  if (values.length === 0) {
    return 'not measured'
  }
  if (reached.length === 0) {
    return `not reached in ${values.length} of ${values.length}`
  }
  return `${show(median(reached))} ${unit} (${show(reached[0])} to ${show(reached.at(-1))})${missed > 0 ? `, not reached in ${missed} of ${values.length}` : ''}`
}

/** What Carbonide wrote about this project, when it is the one that it opened last. Another one can be open before. */
export function lastMapSteps(log, project) {
  const lines = log.split('\n').filter((line) => line.startsWith('[map]'))
  const start = lines.findLastIndex((line) => line.startsWith('[map] Opening'))
  return lines[start] === `[map] Opening ${project}` ? lines.slice(start) : []
}

const valuesOf =(rows, measure) => rows.map((row) => row[measure] ?? null)
const medianOf = (rows, measure) => {
  const values = valuesOf(rows, measure).filter((value) => value !== null)
  return values.length === 0 ? null : median(values)
}

/** Where Carbonide is slower than the fastest other editor. A step that Carbonide never reached counts as slower. */
export function slowerCases({ editors, sizes, rows }) {
  const own = editors.find(({ id }) => id === 'carbonide')
  return sizes.flatMap(({ id: size }) =>
    Object.keys(CASES).flatMap((name) =>
      Object.keys(MEASURES).flatMap((measure) => {
        const of = (editor) => medianOf(rows.filter((row) => row.editor === editor && row.size === size && row.case === name), measure)
        const others = editors.filter(({ id }) => id !== 'carbonide').flatMap((editor) => (of(editor.id) === null ? [] : [{ name: editor.name, ms: of(editor.id) }]))
        const fastest = others.sort((left, right) => left.ms - right.ms)[0]
        const isMeasured = own && rows.some((row) => row.editor === own.id && row.size === size && row.case === name)
        const ms = isMeasured ? of(own.id) : null
        return isMeasured && fastest && (ms === null || ms > fastest.ms) ? [{ size, case: name, measure, ms, fastest }] : []
      })
    )
  )
}

/** The repeats that could not begin as their case says, such as without the other project. Each reason is there once. */
function leftOut({ editors, rows }) {
  const counts = new Map()
  for (const { editor, size, case: name, problem } of rows.filter((row) => row.problem)) {
    const text = `${editors.find(({ id }) => id === editor).name}, ${CASES[name].toLowerCase()}, ${size} project: ${problem}`
    counts.set(text, (counts.get(text) ?? 0) + 1)
  }
  return [...counts].map(([text, count]) => `- ${text} (${count} ${count === 1 ? 'repeat' : 'repeats'})`)
}

/** `rows` has one entry for each repeat of each case. One with a `problem` has no times, and is only named. */
export function report(result) {
  const { computer, editors, missing, sizes, startedAt, repeats } = result
  const rows = result.rows.filter(({ problem }) => !problem)
  const lines = [
    `Measured on ${startedAt.slice(0, 10)}. ${computer}`,
    '',
    `Editors: ${editors.map(({ name, version }) => `${name} ${version}`).join(', ')}.${missing.length > 0 ? ` Not installed: ${missing.join(', ')}.` : ''}`,
    '',
    `Each time is the median of ${repeats}, with the fastest and the slowest.${repeats < TIMES_NEEDED ? ` **That is less than the ${TIMES_NEEDED} that a comparison needs.**` : ''}`
  ]
  for (const { id: size, files } of sizes) {
    lines.push('', `### ${size[0].toUpperCase()}${size.slice(1)} project, ${files.toLocaleString('en-US')} files`, '')
    lines.push(`| Case | Editor | ${Object.values(MEASURES).join(' | ')} | Understood means | Memory when idle |`, `| ${Array(7).fill('---').join(' | ')} |`)
    for (const [name, title] of Object.entries(CASES)) {
      for (const editor of editors) {
        const own = rows.filter((row) => row.editor === editor.id && row.size === size && row.case === name)
        const times = Object.keys(MEASURES).map((measure) => summary(valuesOf(own, measure), 's', seconds))
        lines.push(`| ${[title, editor.name, ...times, editor.understood, summary(valuesOf(own, 'memory'), 'MB', (value) => String(Math.round(value)))].join(' | ')} |`)
      }
    }
  }
  const errors = rows.map(({ error }) => error ?? 0)
  lines.push('', `The map of Carbonide and go to definition are not the same work. A time can be up to ${seconds(Math.max(0, ...errors))} s too long, because a picture of the screen was read only then.`)
  const neverIdle = rows.filter(({ isIdle }) => isIdle === false).length
  if (neverIdle > 0) {
    lines.push('', `In ${neverIdle} of ${rows.length} repeats the editor was never idle, so its memory was read while it still worked.`)
  }
  const out = leftOut(result)
  if (out.length > 0) {
    lines.push('', 'These repeats are not in the tables, because they could not begin as their case says:', '', ...out)
  }
  if (editors.some(({ id }) => id === 'carbonide') && editors.length > 1) {
    const slower = slowerCases({ ...result, rows })
    lines.push('', '### Where Carbonide is slower', '')
    lines.push(
      ...(slower.length === 0
        ? ['In no case that was measured.']
        : slower.map(
            ({ size, case: name, measure, ms, fastest }) =>
              `- ${CASES[name]}, ${size} project, ${MEASURES[measure].toLowerCase()}: ${ms === null ? 'not reached' : `${seconds(ms)} s`}, and ${seconds(fastest.ms)} s in ${fastest.name}`
          ))
    )
    for (const { size, case: name } of slower.filter(({ measure }) => measure === 'understood')) {
      const { steps = [] } = rows.findLast((row) => row.editor === 'carbonide' && row.size === size && row.case === name)
      if (steps.length > 0) {
        lines.push('', `What Carbonide wrote in the last ${CASES[name].toLowerCase()} of the ${size} project:`, '', '```', ...steps, '```')
      }
    }
  }
  return `${lines.join('\n')}\n`
}
