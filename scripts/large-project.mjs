import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { largeProject, largeProjectWithParts } from '../src/host/compilers/next/large.fixtures.ts'

/** About 1,600 code files. The ones that are no page get more functions, so that they are as long as real ones. */
export function makeLargeProject(target) {
  const files = [
    ['package.json', '{ "dependencies": { "next": "16.0.0" } }'],
    ['tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }'],
    ...largeProject(500),
    ...largeProjectWithParts(220)
  ]
  for (const [file, text] of files) {
    const isPage = file.endsWith('page.tsx') || file.endsWith('.json')
    const more = isPage ? [] : Array.from({ length: 12 }, (_, index) => helper(`${file.replace(/\W/g, '_')}_${index}`))
    mkdirSync(dirname(join(target, file)), { recursive: true })
    writeFileSync(join(target, file), [text, ...more].join('\n'))
  }
  return target
}

function helper(name) {
  return `
/** Adds the total to each row of ${name}. */
export function with_${name}(input, options = {}) {
  const rows = (input ?? []).filter((row) => row.id !== null).map((row) => ({ ...row, label: \`\${row.name} x\`, total: row.a + row.b }))
  if (options.isSorted) { rows.sort((left, right) => left.total - right.total) }
  return rows.length > 0 ? rows : null
}`
}
