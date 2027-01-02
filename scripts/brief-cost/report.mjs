// Turns the saved runs into the tables of the report.
import { TOKEN_KINDS } from './usage.mjs'

const LARGE_PROJECT_FILES = 10_000

/** What Claude reported for all runs so far, also for those that did not finish. */
export function spentByClaude(results) {
  return results.runs.reduce((sum, run) => sum + (run.agent === 'claude' ? run.requests.reduce((all, { costUsd }) => all + (costUsd ?? 0), 0) : 0), 0)
}

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length

/** The mean and the range. Null when a run did not report it. */
function spread(values) {
  return values.length === 0 || values.some((value) => value === null || value === undefined)
    ? null
    : { mean: mean(values), low: Math.min(...values), high: Math.max(...values) }
}

/** Runs with the same one can be compared. Early runs have no mode and no model, which were the default ones. */
export const caseOf = ({ project, agent, permissionMode, model }) => JSON.stringify([project, agent, permissionMode ?? 'supervised', model ?? null])

/** One entry for each project, agent, mode and model that was asked for, from its complete runs. */
export function summarize(results) {
  const cases = new Map()
  for (const run of results.runs) {
    const key = caseOf(run)
    cases.set(key, [...(cases.get(key) ?? []), run])
  }
  return [...cases.values()].map((runs) => {
    const [{ project, agent, permissionMode: mode = 'supervised' }] = runs
    const { files, briefs } = results.projects[project]
    const complete = runs.filter(({ status }) => status === 'complete')
    const all = (read) => spread(complete.map(read))
    return {
      project,
      agent,
      mode,
      models: [...new Set(complete.flatMap(({ models }) => models))],
      complete: complete.length,
      failed: runs.length - complete.length,
      tokens: Object.fromEntries(TOKEN_KINDS.map((kind) => [kind, all(({ tokens }) => tokens?.[kind])])),
      costUsd: all(({ costUsd }) => costUsd),
      requests: all(({ requests }) => requests.length),
      ms: all(({ ms }) => ms),
      costPerFile: all(({ costUsd }) => (costUsd === null ? null : costUsd / files)),
      costPerBrief: all(({ costUsd }) => (costUsd === null ? null : costUsd / briefs)),
      tokensPerFile: all(({ tokens }) => (tokens && Object.values(tokens).every((count) => count !== null) ? Object.values(tokens).reduce((sum, count) => sum + count, 0) / files : null)),
      held: complete.some(({ context }) => context) ? shares(complete.map(({ context }) => context?.held ?? {})) : null,
      added: complete.some(({ context }) => context) ? shares(complete.map(({ context }) => context?.added ?? {})) : null
    }
  })
}

/** The part that each kind of text has in the sum of all runs. */
function shares(parts) {
  const sums = {}
  for (const [kind, tokens] of parts.flatMap((part) => Object.entries(part))) {
    sums[kind] = (sums[kind] ?? 0) + tokens
  }
  const total = Object.values(sums).reduce((sum, tokens) => sum + tokens, 0) || 1
  return Object.fromEntries(Object.entries(sums).sort(([, left], [, right]) => right - left).map(([kind, tokens]) => [kind, tokens / total]))
}

const PART_NAMES = {
  start: 'System prompt, tools and instructions',
  request: 'Requests of Carbonide',
  skills: 'Text of the two skills',
  code: 'Code that it read',
  script: 'Output of the brief script',
  answers: 'What the agent wrote',
  other: 'Other results of tools',
  hidden: 'Added later without a message, such as tools, reminders and hidden thinking'
}

function show(range, format) {
  if (!range) {
    return 'not reported'
  }
  const [middle, low, high] = [range.mean, range.low, range.high].map(format)
  return low === high ? middle : `${middle} (${low} to ${high})`
}

const count = (value) => Math.round(value).toLocaleString('en-US')
const dollars = (value) => `$${value.toFixed(2)}`
const smallDollars = (value) => `$${value.toFixed(4)}`
const minutes = (value) => `${(value / 60_000).toFixed(1)} min`
const percent = (value) => `${(value * 100).toFixed(0)}%`

const table = (head, rows) => [head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n')

export function renderReport(results) {
  const cases = summarize(results)
  const measured = cases.filter(({ complete }) => complete > 0)
  const projects = table(
    ['Project', 'Source', 'Commit', 'Code files', 'Files with a brief', 'Symbols', 'Features and capabilities', 'Briefs'],
    Object.entries(results.projects).map(([name, project]) =>
      [name, project.source, `\`${project.commit.slice(0, 12)}\``, project.codeFiles, project.files, project.symbols, project.groups, project.briefs]
    )
  )
  const namesOf = ({ project, agent, mode, models }) => [project, agent, mode, models.join(', ') || 'not reported']
  const totals = table(
    ['Project', 'Agent', 'Mode', 'Model', 'Complete runs', 'Input', 'Cache writes', 'Cache reads', 'Output', 'Cost', 'Requests', 'Time'],
    measured.map((entry) => [
      ...namesOf(entry),
      entry.complete,
      ...TOKEN_KINDS.map((kind) => show(entry.tokens[kind], count)),
      show(entry.costUsd, dollars),
      show(entry.requests, count),
      show(entry.ms, minutes)
    ])
  )
  const each = table(
    ['Project', 'Agent', 'Mode', 'Model', 'Cost per file', 'Cost per brief', 'Tokens per file', `Estimate for ${count(LARGE_PROJECT_FILES)} files`],
    measured.map((entry) => [
      ...namesOf(entry),
      show(entry.costPerFile, smallDollars),
      show(entry.costPerBrief, smallDollars),
      show(entry.tokensPerFile, count),
      entry.costPerFile ? show(entry.costPerFile, (value) => `$${count(value * LARGE_PROJECT_FILES)}`) : 'no cost reported'
    ])
  )
  const parts = measured
    .filter(({ held }) => held)
    .map(
      (entry) =>
        `${namesOf(entry).join(', ')}:\n\n${table(
          ['Part of the context', 'Counted once', 'Counted for each call that had it'],
          Object.entries(entry.held).map(([kind, share]) => [PART_NAMES[kind], percent(entry.added[kind] ?? 0), percent(share)])
        )}`
    )
  const unfinished = results.runs.filter(({ status }) => status !== 'complete')
  return [
    '### Projects',
    projects,
    '### Complete first fills',
    measured.length > 0 ? totals : 'No run is complete yet.',
    ...(measured.length > 0 ? ['### For each file and brief', each] : []),
    ...(parts.length > 0 ? ['### What is in the context', ...parts] : []),
    ...(unfinished.length > 0
      ? [
          '### Runs that did not finish',
          table(
            ['Project', 'Agent', 'Mode', 'Started', 'Requests', 'Input', 'Cache writes', 'Cache reads', 'Output', 'Cost', 'Why'],
            unfinished.map((run) => [
              run.project,
              run.agent,
              run.permissionMode ?? 'supervised',
              run.startedAt.slice(0, 16),
              run.requests.length,
              ...TOKEN_KINDS.map((kind) => (Number.isFinite(run.tokens?.[kind]) ? count(run.tokens[kind]) : 'not reported')),
              Number.isFinite(run.costUsd) ? dollars(run.costUsd) : 'not reported',
              // The whole reason is in the results.
              `${run.status}: ${(run.reason ?? '').replace(/[\s|]+/g, ' ').split('. ')[0]}`
            ])
          )
        ]
      : []),
    `All Claude runs together: ${dollars(spentByClaude(results))}, as Claude reports it.`
  ].join('\n\n')
}
