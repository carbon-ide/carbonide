import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { inventory } from '../../graph/discover'
import { loadProject } from './load'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../fixtures')
const root = join(fixturesDir, 'bike-depot')

type Entry = { [key: string]: unknown }
type Link = { fromPage?: string; toPage: string; label: string | null; note?: string }
type Expected = {
  startPage: string
  pages: Array<{ page: string; file: string }>
  signInArea: { folder: string; pages: string[] }
  sidebar: { links: Link[] }
  links: Link[]
  linksThatCannotBeRead: Array<{ label: string | null; note?: string }>
  pagesWithoutLink: Array<{ page: string }>
  apiRoutes: Array<{ route: string; method: string; file: string }>
  pageParts: Array<{
    page: string
    parts: Array<{ name: string; group: string }>
    connections: Array<{ from: string; to?: string; toPage?: string }>
    notConnections: Array<{ from: string; to: string }>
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
