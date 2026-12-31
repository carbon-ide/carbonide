import { describe, expect, it } from 'vitest'
import { heapUsed } from '../briefs/testkit'
import { parseFile } from './parse'

describe('parseFile', () => {
  it('extracts imports, functions, and call names with the TypeScript compiler API', () => {
    const source = `
      import { greet } from "@/lib/greet";
      export default function Page() {
        greet("world");
        return null;
      }
    `
    const parsed = parseFile('app/page.tsx', source)
    expect(parsed.imports).toEqual(['@/lib/greet'])
    const page = parsed.functions.find((fun) => fun.name === 'Page')
    expect(page?.uses).toEqual([
      { kind: 'calls', text: 'greet', line: 4, target: { import: 'greet', path: [] } }
    ])
  })

  it('keeps no text of the source in memory', () => {
    const size = 4_000_000
    // Built at run time, so that nothing else holds the text.
    const parse = (index: number) =>
      parseFile(
        `lib/file${index}.tsx`,
        [
          `import { importedFunctionName as renamedFunctionName } from './other-file-${index}'`,
          "export { passedOnFunctionName } from './passed-on-file'",
          'export function ComponentWithLongName() {',
          '  someClientObject.someLongMethodName(renamedFunctionName)',
          '  return <SomeOtherComponent />',
          '}',
          `// ${String(index).repeat(size)}`
        ].join('\n')
      )
    parse(0)
    const before = heapUsed()
    const kept = [1, 2, 3, 4].map(parse)
    expect(heapUsed() - before).toBeLessThan(size)
    expect(kept[0]?.functions[0]?.uses.map(({ text }) => text)).toEqual([
      'someClientObject.someLongMethodName',
      'renamedFunctionName',
      'SomeOtherComponent'
    ])
  })

  it('marks client files and HTTP method exports', () => {
    const client = parseFile(
      'components/Button.tsx',
      '"use client";\nexport function Button() { return null }\n'
    )
    expect(client.client).toBe(true)

    const route = parseFile(
      'app/api/hello/route.ts',
      'export function GET() { return new Response("ok") }\nexport function POST() { return new Response("no") }\n'
    )
    expect(route.httpMethods).toEqual(['GET', 'POST'])
  })

  it('treats use client as a directive, not a substring', () => {
    const commented = parseFile(
      'app/page.tsx',
      '// Do not add "use client" here\nexport default function Page() { return null }\n'
    )
    expect(commented.client).toBe(false)

    const header = `${'// pad\n'.repeat(80)}"use client";\nexport function Button() { return null }\n`
    expect(parseFile('components/Button.tsx', header).client).toBe(true)
  })

  it('badges exported HTTP methods and skips overload signatures', () => {
    const route = parseFile(
      'app/api/hello/route.ts',
      [
        'function handler() { return new Response("ok") }',
        'export { handler as GET, handler as POST }',
        'function local() {}',
        'export function PUT() { return new Response("no") }',
        'function overloaded(value: string): string',
        'function overloaded(value: number): string',
        'function overloaded(value: string | number): string { return String(value) }',
        'export { overloaded }'
      ].join('\n')
    )
    expect(route.httpMethods).toEqual(['GET', 'POST', 'PUT'])
    expect(route.functions.filter((fun) => fun.name === 'overloaded')).toHaveLength(1)
    expect(route.functions.some((fun) => fun.name === 'local')).toBe(true)
  })
})
