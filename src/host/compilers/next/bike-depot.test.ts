import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import type { GraphNode } from '../../../shared/graph'
import { inventory } from '../../graph/discover'
import { loadProject } from './load'
import { readAll } from './parts.fixtures'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../fixtures')
const root = join(fixturesDir, 'bike-depot')

type Entry = { [key: string]: unknown }
type Place = { kind: string; label: string | null; file: string; line: number; note?: string }
type Link = Place & { fromPage?: string; toPage: string; condition?: string }
type Expected = {
  startPage: string
  pages: Array<{ page: string; file: string }>
  signInArea: {
    folder: string
    name: string
    signInNeeded: boolean
    sendsToPage: string
    checks: Array<{ file: string; line: number }>
    pages: string[]
  }
  sidebar: { name: string; shownBy: { file: string }; links: Link[] }
  distances: Array<{ page: string; clicks: number; pathPages: string[] }>
  links: Link[]
  linksThatCannotBeRead: Array<Place & { fromPage: string }>
  pagesWithoutLink: Array<{ page: string }>
  apiRoutes: Array<{ route: string; method: string; file: string }>
  pageParts: Array<{
    page: string
    parts: Array<{ name: string; group: string; file: string; line: number; alsoOnPages?: string[] }>
    connections: Array<{ from: string; to?: string; toPage?: string; label?: string | null; file: string; line: number }>
    notConnections: Array<{ from: string; to: string; file: string; line: number }>
  }>
}

const expected = JSON.parse(
  readFileSync(join(fixturesDir, 'bike-depot.expected.json'), 'utf8')
) as Expected

/** Every object in the expected results, however deep. */
function entries(value: unknown): Entry[] {
  if (Array.isArray(value)) {
    return value.flatMap(entries)
  }
  if (typeof value !== 'object' || value === null) {
    return []
  }
  return [value as Entry, ...Object.values(value).flatMap(entries)]
}

function sourceLine(file: string, line: number): string | undefined {
  return readFileSync(join(root, file), 'utf8').trimEnd().split('\n')[line - 1]
}

/** The names that a file imports from `@/`, without types. */
function projectImports(file: string): string[] {
  const text = readFileSync(join(root, file), 'utf8')
  return ts
    .createSourceFile(file, text, ts.ScriptTarget.ES2022)
    .statements.filter(ts.isImportDeclaration)
    .flatMap(({ importClause, moduleSpecifier }) => {
      const fromProject = ts.isStringLiteral(moduleSpecifier) && moduleSpecifier.text.startsWith('@/')
      if (!fromProject || !importClause || importClause.isTypeOnly) {
        return []
      }
      const { name, namedBindings } = importClause
      const named =
        namedBindings && ts.isNamedImports(namedBindings)
          ? namedBindings.elements
              .filter((element) => !element.isTypeOnly)
              .map((element) => (element.propertyName ?? element.name).text)
          : []
      return name ? [name.text, ...named] : named
    })
}

async function loadGraph() {
  const loaded = await loadProject(root)
  if (!loaded.ok) {
    throw new Error(loaded.error)
  }
  return loaded
}

describe('the bike-depot fixture', () => {
  it('loads without unreadable files', async () => {
    const loaded = await loadGraph()
    expect(loaded.unreadable).toEqual([])
  })

  it('has no syntax errors', () => {
    const errors = inventory(root)
      .files.filter((file) => /\.tsx?$/.test(file))
      .flatMap((file) => {
        const { diagnostics } = ts.transpileModule(readFileSync(join(root, file), 'utf8'), {
          fileName: file,
          reportDiagnostics: true,
          compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 }
        })
        return (diagnostics ?? []).map((item) => `${file}: ${String(item.messageText)}`)
      })
    expect(errors).toEqual([])
  })
})

describe('the links between the pages of bike-depot', () => {
  const layout = `layout:${expected.sidebar.shownBy.file}`
  const text = (from: string, to: string, { kind, label, file, line }: Place): string =>
    `${from} -> ${to} by ${kind} ${JSON.stringify(label)} at ${file}:${line}`

  /** The expected results have the labels that stand in the code. "a row" and "after saving" are compared below. */
  async function read() {
    const { edges, linkGaps } = (await loadGraph()).graph
    const links = edges.flatMap(({ from, to, label, link }) => (link ? [{ from, to, label, ...link }] : []))
    const inCode = <T extends { label: string; labelFrom: string }>(link: T) => ({
      ...link,
      label: link.labelFrom === 'code' ? link.label : null
    })
    return { links, inCode, gaps: linkGaps }
  }

  it('are exactly the expected ones', async () => {
    const { links, inCode } = await read()
    const ofPages = links.filter(({ from }) => from.startsWith('route:'))
    expect(ofPages.map((link) => text(link.from, link.to, inCode(link))).sort()).toEqual(
      expected.links.map((link) => text(`route:${link.fromPage}`, `route:${link.toPage}`, link)).sort()
    )
    for (const { kind, automatic } of links) {
      expect(automatic).toBe(kind === 'redirect')
    }
  })

  it('keep the sidebar and the sign-in check as links of the layout', async () => {
    const { links, inCode } = await read()
    const others = links.filter(({ from }) => !from.startsWith('route:'))
    const { checks, sendsToPage } = expected.signInArea
    expect(others.map((link) => text(link.from, link.to, inCode(link))).sort()).toEqual(
      [
        ...expected.sidebar.links.map((link) => text(layout, `route:${link.toPage}`, link)),
        ...checks.map(({ file, line }) =>
          text(file === expected.sidebar.shownBy.file ? layout : `middleware:${file}`, `route:${sendsToPage}`, {
            kind: 'redirect',
            label: null,
            file,
            line
          })
        )
      ].sort()
    )
  })

  it('say who a redirect is for only where the code shows it', async () => {
    const { links } = await read()
    const { checks, sendsToPage } = expected.signInArea
    const said = (to: string, { file, line, condition }: { file: string; line: number; condition?: string }): string =>
      `${to} ${condition} at ${file}:${line}`
    expect(links.filter(({ condition }) => condition).map((link) => said(link.to, link)).sort()).toEqual(
      [
        ...expected.links.filter(({ condition }) => condition).map((link) => said(`route:${link.toPage}`, link)),
        ...checks.map((check) => said(`route:${sendsToPage}`, { ...check, condition: 'signed-out' }))
      ].sort()
    )
  })

  it('give the expected sign-in area, sidebar and distances', async () => {
    const { pageFlow } = (await loadGraph()).graph
    const { name, signInNeeded, sendsToPage, pages, checks } = expected.signInArea
    const ids = (list: string[]): string[] => list.map((page) => `route:${page}`)
    expect(pageFlow?.areas.map((area) => ({ ...area, pages: [...area.pages].sort() }))).toEqual([
      { name, signInNeeded, to: `route:${sendsToPage}`, pages: ids(pages).sort(), checks: checks.map(({ file, line }) => ({ file, line })) }
    ])
    expect(pageFlow?.menus).toEqual([
      { layout, name: expected.sidebar.name, pages: ids(expected.sidebar.links.map(({ toPage }) => toPage)) }
    ])
    const byPage = <T extends { page: string }>(list: T[]): T[] => [...list].sort((a, b) => (a.page < b.page ? -1 : 1))
    expect(byPage(pageFlow?.distances ?? [])).toEqual(
      byPage(expected.distances.map(({ page, clicks, pathPages }) => ({ page: `route:${page}`, clicks, path: ids(pathPages) })))
    )
  })

  it('are called a row or after saving only where the code shows it', async () => {
    const { links } = await read()
    const named = (source: string): string[] =>
      links
        .filter(({ labelFrom }) => labelFrom === source)
        .map(({ from, to, label }) => `${from} -> ${to}: ${label}`)
        .sort()
    expect(named('row')).toEqual([
      'route:/bikes -> route:/bikes/[bikeId]: a row',
      'route:/bikes/[bikeId]/rides -> route:/riders/[riderId]: a row',
      'route:/repairs -> route:/repairs/[repairId]: a row',
      'route:/reports -> route:/stations/[stationId]: a row',
      'route:/riders -> route:/riders/[riderId]: a row',
      'route:/stations -> route:/stations/[stationId]: a row',
      'route:/stations/[stationId] -> route:/stations/[stationId]/docks/[dockId]: a row'
    ])
    expect(named('saving')).toEqual([
      'route:/bikes/[bikeId] -> route:/repairs/[repairId]: after saving',
      'route:/bikes/new -> route:/bikes/[bikeId]: after saving'
    ])
    expect(links.filter(({ labelFrom, label }) => labelFrom === 'none' && label !== '')).toEqual([])
  })

  it('leave open exactly what the expected results leave open', async () => {
    const { inCode, gaps } = await read()
    expect(gaps?.unreadable.map((link) => text(link.from, '?', inCode(link))).sort()).toEqual(
      expected.linksThatCannotBeRead.map((link) => text(`route:${link.fromPage}`, '?', link)).sort()
    )
    // Another website and a part of the same page are no gaps.
    expect(gaps?.noPage).toEqual([])
    expect([...(gaps?.withoutLink ?? [])].sort()).toEqual(
      expected.pagesWithoutLink.map(({ page }) => `route:${page}`).sort()
    )
  })
})

describe('the parts of the pages of bike-depot', () => {
  /** The nodes with code by file and first line, and who uses what, where a function includes the ones inside it. */
  async function read() {
    const { nodes } = (await loadGraph()).graph
    const byId = new Map(nodes.map((node) => [node.id, node]))
    const nodeAt = (file: string, line: number) =>
      nodes.find((node) => node.file === file && node.code?.line === line && node.kind !== 'class')
    const inside = (id: string): GraphNode[] =>
      nodes.flatMap((node) => (node.id === id ? [node] : node.parent === id ? inside(node.id) : []))
    const usesOf = (id: string) =>
      inside(id).flatMap((node) => (node.code?.uses ?? []).map((use) => ({ ...use, file: node.file })))
    return { byId, nodeAt, usesOf }
  }

  /** What has an entry of its own. Pages, addresses and the files of Next.js in a folder are not used by a function. */
  const isFunction = ({ name }: { name: string }): boolean => /^\w+$/.test(name)

  it.each(expected.pageParts.map((item) => [item.page, item] as const))(
    'match the expected results of %s',
    async (page, { parts, connections, notConnections }) => {
      const { byId, nodeAt, usesOf } = await read()
      const pageFile = expected.pages.find((item) => item.page === page)?.file
      const pageNode = [...byId.values()].find(
        (node) => node.file === pageFile && node.code?.exported && node.kind === 'function'
      )
      const idOf = (name: string): string => {
        const part = parts.find((item) => item.name === name)
        const id = part && nodeAt(part.file, part.line)?.id
        if (!id) {
          throw new Error(`${name} has no entry`)
        }
        return id
      }

      // Every part has an entry where the expected results say, and the page leads to exactly these parts.
      const pageUses = usesOf(pageNode?.id ?? '')
      const targets = (kinds: string[]): string[] =>
        [...new Set(pageUses.flatMap(({ kind, to }) => (to && kinds.includes(kind) ? [to] : [])))].sort()
      const idsIn = (group: string): string[] =>
        parts.filter((part) => part.group === group && isFunction(part)).map(({ name }) => idOf(name)).sort()
      expect(targets(['calls'])).toEqual(idsIn('reads'))
      expect(targets(['shows'])).toEqual(idsIn('shows'))
      const actions = idsIn('shows')
        .flatMap((id) => [...usesOf(id).map(({ to }) => to), id])
        .filter((id) => id !== null && byId.get(id)?.code?.serverAction)
      expect([...new Set(actions)].sort()).toEqual(idsIn('does'))

      for (const { from, to, file, line } of connections) {
        if (to === undefined || !isFunction({ name: to })) {
          continue
        }
        const use = [...usesOf(idOf(from)), ...pageUses].find(
          (item) => item.file === file && item.line === line && item.to === idOf(to)
        )
        expect(use, `${from} to ${to}`).toBeDefined()
        // A part that gives data to another one is loaded by the page that shows the other one.
        if (file === pageFile) {
          expect(pageUses.some((item) => item.to === idOf(from))).toBe(true)
        }
      }
      for (const { from, to, file, line } of notConnections) {
        const there = usesOf(idOf(from)).filter((item) => item.file === file && item.line === line)
        expect(there).toEqual([{ kind: 'calls', text: 'countdown.restart', line, to: null, file }])
        expect(there.some((item) => item.to === idOf(to))).toBe(false)
      }
    }
  )
})

describe('the read parts of the pages of bike-depot', () => {
  async function read(page: string) {
    const { parts } = await loadGraph()
    const result = parts && readAll(parts).of(`route:${page}`)
    if (!result?.isRead) {
      throw new Error(`${page} has no parts`)
    }
    return result
  }

  it.each(expected.pageParts.map((item) => [item.page, item] as const))(
    'are exactly the expected ones of %s',
    async (page, { parts, connections }) => {
      const result = await read(page)
      const place = ({ file, line }: { file: string; line: number }): string => `${file}:${line}`
      expect(
        result.parts.map((part) => `${part.group} ${part.name} at ${place(part)}, also on ${part.alsoOn.join()}`).sort()
      ).toEqual(
        parts
          .map((part) => `${part.group} ${part.name} at ${place(part)}, also on ${(part.alsoOnPages ?? []).map((url) => `route:${url}`).join()}`)
          .sort()
      )

      const names = new Map(result.parts.map(({ id, name }) => [id, name]))
      const said = (from: string, to: string, label: string | null | undefined, at: { file: string; line: number }): string =>
        `${from} -> ${to} ${JSON.stringify(label ?? null)} at ${place(at)}`
      expect(
        result.connections
          .map((item) =>
            said(names.get(item.from) ?? '', names.get(item.to) ?? item.to, item.labelFrom === 'code' ? item.label : null, item)
          )
          .sort()
      ).toEqual(
        connections.map((item) => said(item.from, item.to ?? `route:${item.toPage}`, item.label, item)).sort()
      )
    }
  )

  it('are read for every other page too', async () => {
    const named = async (page: string): Promise<string[]> => (await read(page)).parts.map(({ group, name }) => `${group} ${name}`)
    expect(await named('/')).toEqual(['reads getUser'])
    expect(await named('/help')).toEqual([])
    expect(await named('/login')).toEqual(['shows LoginForm', 'does signIn', 'shown instead error.tsx'])
    expect(await named('/bikes/new')).toEqual(['shows NewBikeForm', 'does createBike'])
    expect(await named('/stations')).toEqual([
      'reads getStations',
      'reads getNotices',
      'shows Notices',
      'shows StationTable',
      'shown instead loading.tsx'
    ])
  })
})

describe('the expected results of bike-depot', () => {
  it('name files and lines that exist and still hold the same code', () => {
    const located = entries(expected).filter((entry) => 'file' in entry)
    expect(located.length).toBeGreaterThan(0)
    const wrong: string[] = []
    for (const entry of located) {
      const file = String(entry.file)
      if (!existsSync(join(root, file))) {
        wrong.push(`${file} does not exist`)
        continue
      }
      if (entry.line === undefined) {
        continue
      }
      const line = Number(entry.line)
      const code = entry.code
      if (typeof code !== 'string' || code === '' || !sourceLine(file, line)?.includes(code)) {
        wrong.push(`${file}:${line} does not have ${String(code)}`)
      }
      if (typeof entry.label === 'string') {
        const labelLine = Number(entry.labelLine ?? line)
        const labelFile = String(entry.labelFile ?? file)
        if (!sourceLine(labelFile, labelLine)?.includes(entry.label)) {
          wrong.push(`${labelFile}:${labelLine} does not have the label ${entry.label}`)
        }
      }
    }
    expect(wrong).toEqual([])
  })

  it('name exactly the pages and API routes of the project', async () => {
    const { graph } = await loadGraph()
    const routes = graph.nodes.filter((node) => node.kind === 'route').map((node) => node.id)
    expect(expected.pages.map(({ page }) => `route:${page}`).sort()).toEqual(routes.sort())
    const endpoints = graph.nodes.filter((node) => node.kind === 'endpoint')
    // The parser finds no method for some routes, so the addresses are compared too.
    const addresses = new Set(expected.apiRoutes.map(({ route }) => `endpoint:${route}`))
    expect([...addresses].sort()).toEqual(endpoints.map(({ id }) => id).sort())
    const methods = endpoints.flatMap(({ id, badges }) =>
      badges.filter((badge) => badge !== 'server').map((method) => `${method} ${id}`)
    )
    expect(
      expected.apiRoutes.map(({ route, method }) => `${method} endpoint:${route}`).sort()
    ).toEqual(methods.sort())
  })

  it('name every part that a page with parts imports from the project', () => {
    for (const { page, parts } of expected.pageParts) {
      const file = expected.pages.find((item) => item.page === page)?.file ?? ''
      const imported = projectImports(file)
      expect(imported.length).toBeGreaterThan(0)
      const names = parts.map((part) => part.name)
      expect(imported.filter((name) => !names.includes(name))).toEqual([])
    }
  })

  it('name only pages from their own list of pages', () => {
    const known = new Set(expected.pages.map(({ page }) => page))
    const named = entries(expected).flatMap((entry) =>
      Object.entries(entry)
        .filter(([key]) => /pages?$/i.test(key))
        .flatMap(([, value]) => value)
        .filter((value) => typeof value === 'string')
    )
    expect(named.length).toBeGreaterThan(known.size)
    expect(named.filter((page) => !known.has(page))).toEqual([])
  })

  it('open the page that the address in the code leads to', () => {
    const shape = (path: string) => path.replace(/\$\{[^}]*\}|\[[^\]]*\]/g, '*')
    const links = entries(expected).filter((entry) => typeof entry.toPage === 'string')
    expect(links.length).toBeGreaterThan(expected.links.length)
    const wrong = links.flatMap((entry) => {
      const { file, line, toPage } = entry
      const text = sourceLine(String(file), Number(line)) ?? ''
      const address = /(["'`])(\/.*?)\1/.exec(text)?.[2] ?? ''
      const ending = entry.query === undefined ? '' : `?${entry.query}`
      // The connections in pageParts do not list the query.
      const same =
        'from' in entry
          ? shape(address).split('?')[0] === shape(String(toPage))
          : shape(address) === shape(`${toPage}${ending}`) && address.endsWith(ending)
      return same ? [] : [`${file}:${line} opens ${address}, not ${toPage}${ending}`]
    })
    expect(wrong).toEqual([])
  })

  it('cover every line of the project that can open a page', () => {
    const { pageParts: _parts, ...withoutParts } = expected
    const covered = new Set(entries(withoutParts).map((entry) => `${entry.file}:${entry.line}`))
    const missing = inventory(root)
      .files.filter((file) => /\.tsx?$/.test(file))
      .flatMap((file) =>
        readFileSync(join(root, file), 'utf8')
          .split('\n')
          .flatMap((text, index) =>
            /\bhref(=|: )|router\.(push|replace)\(|\bredirect\(/.test(text)
              ? [`${file}:${index + 1}`]
              : []
          )
      )
      .filter((place) => !covered.has(place))
    expect(missing).toEqual([])
  })

  it('agree with themselves', () => {
    const pages = expected.pages.map(({ page }) => page)
    const opened = new Set([...expected.links, ...expected.sidebar.links].map((link) => link.toPage))
    expect(expected.pagesWithoutLink.map(({ page }) => page)).toEqual(
      pages.filter((page) => page !== expected.startPage && !opened.has(page))
    )
    expect(expected.signInArea.pages).toEqual(
      expected.pages
        .filter(({ file }) => file.startsWith(`${expected.signInArea.folder}/`))
        .map(({ page }) => page)
    )
    // Only the pages without a link have no distance.
    const reached = new Set(expected.distances.map(({ page }) => page))
    expect(pages.filter((page) => !reached.has(page))).toEqual(expected.pagesWithoutLink.map(({ page }) => page))
    for (const { parts, connections, notConnections } of expected.pageParts) {
      const names = parts.map((part) => part.name)
      for (const part of parts) {
        expect(['reads', 'shows', 'does', 'shown instead']).toContain(part.group)
      }
      for (const { from, to, toPage } of [
        ...connections,
        ...notConnections.map((item) => ({ ...item, toPage: undefined }))
      ]) {
        expect(names).toContain(from)
        if (toPage === undefined) {
          expect(names).toContain(to)
        }
      }
    }
  })

  it('say why when there is no label', () => {
    const silent = [...expected.links, ...expected.sidebar.links, ...expected.linksThatCannotBeRead]
      .filter((link) => link.label === null && !link.note)
    expect(silent).toEqual([])
  })
})
