// Decides which runs to do, one after the other, and keeps the numbers of each.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createAgent, refusalOf } from './agents.mjs'
import { copyProject, countProject, fillBriefs, openProject } from './fill.mjs'
import { caseOf, spentByClaude } from './report.mjs'

export function readResults(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { projects: {}, skipped: {}, runs: [] }
}

/** The old file stays whole until the new one is there. */
function saveResults(file, results) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(`${file}.tmp`, `${JSON.stringify(results, null, 2)}\n`)
  renameSync(`${file}.tmp`, file)
}

/** Claude fills every project. Codex and Cursor fill only the first one, to keep the runs small. */
export function plannedCases(projects, agents) {
  return projects.flatMap((project, index) =>
    agents.filter((agent) => agent === 'claude' || index === 0).map((agent) => ({ project, agent }))
  )
}

/**
 * Does the runs that the results do not have yet. `projects` is a list of `{ name, folder, source }`. Returns why it
 * stopped early, or null.
 */
export async function measure(app, { projects, agents, runs, budgetUsd, model, permissionMode = 'supervised', file, countOnly = false, log = () => undefined, make = createAgent, home }) {
  const results = readResults(file)
  const save = () => saveResults(file, results)

  async function withCopy(project, provider, work) {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-brief-cost-')))
    let opened = null
    try {
      const root = join(folder, project.name)
      mkdirSync(root)
      const source = copyProject(project.folder, root)
      const agent = provider ? make(provider, app, { folder }) : null
      const open = { root, runsDir: join(folder, 'runs'), closed: folder, adapters: agent ? [agent.adapter] : [], home }
      opened = await openProject(app, open)
      await opened.addSkills()
      return await work(opened, source, agent)
    } finally {
      await opened?.stop()
      rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }

  for (const project of projects) {
    const counted = await withCopy(project, null, async (opened, source) => ({ ...source, ...(await countProject(opened, app)) }))
    const known = results.projects[project.name]
    if (known && known.commit !== counted.commit && results.runs.some((run) => run.project === project.name)) {
      throw new Error(`The results have runs of ${project.name} at another commit. Use another file for the new ones.`)
    }
    results.projects[project.name] = { source: project.source ?? known?.source ?? project.name, ...counted }
    log(`${project.name}: ${counted.files} files, ${counted.symbols} symbols, ${counted.groups} features and capabilities, ${counted.requests} requests`)
    save()
  }
  if (countOnly) {
    return null
  }

  for (const { project, agent: provider } of plannedCases(projects, agents)) {
    const planned = { project: project.name, agent: provider, permissionMode, model: model ?? null }
    const isOwn = (run) => caseOf(run) === caseOf(planned)
    while (results.runs.filter((run) => isOwn(run) && run.status === 'complete').length < runs) {
      const spent = spentByClaude(results)
      if (spent >= budgetUsd) {
        return `The Claude runs cost $${spent.toFixed(2)}, and the limit is $${budgetUsd}.`
      }
      const record = await withCopy(project, provider, async (opened, _source, { adapter, meter }) => {
        const refusal = await refusalOf(adapter)
        if (refusal) {
          results.skipped[provider] = refusal
          save()
          return null
        }
        delete results.skipped[provider]
        log(`${project.name} with ${provider}, run ${results.runs.filter(isOwn).length + 1}:`)
        const entry = { ...planned, startedAt: new Date().toISOString() }
        results.runs.push(entry)
        return fillBriefs(opened, { meter, provider, model, permissionMode, record: entry, save, log })
      })
      if (!record) {
        log(`${provider} is skipped. ${results.skipped[provider]}`)
        break
      }
      log(`  ${record.status}${record.reason ? `: ${record.reason}` : ''}`)
      if (record.status === 'usage-limit') {
        return `${provider} has no usage left: ${record.reason}`
      }
      if (record.status !== 'complete') {
        // The same failure would only cost more.
        break
      }
    }
  }
  return null
}
