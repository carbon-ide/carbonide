import { describe, expect, it } from 'vitest'
import type { NodeBrief } from './briefs'
import { MAX_REQUEST_FILES, briefRequest } from './brief-request'
import type { Graph, GraphNode } from './graph'

const MISSING: NodeBrief = { status: 'missing', line: null }
const STALE: NodeBrief = { status: 'stale', line: 'Old words' }
const CURRENT: NodeBrief = { status: 'current', line: 'Fits' }

function fileNode(path: string): GraphNode {
  return { id: `file:${path}`, kind: 'file', file: path, group: 'feat:pages:blog' } as unknown as GraphNode
}

function symbolNode(path: string, symbol: string): GraphNode {
  return { id: `fn:${path}::${symbol}:0`, kind: 'fn', file: path, symbol, group: 'feat:pages:blog' } as unknown as GraphNode
}

function graphOf(nodes: GraphNode[]): Graph {
  return {
    nodes,
    edges: [],
    groups: [
      { id: 'cap:pages', kind: 'cap', label: 'Pages' },
      { id: 'feat:pages:blog', kind: 'feat', label: 'blog', parent: 'cap:pages' }
    ]
  } as unknown as Graph
}

const GREET = graphOf([fileNode('lib/greet.ts'), symbolNode('lib/greet.ts', 'greet'), symbolNode('lib/greet.ts', 'bye')])
const FILE = 'file:lib/greet.ts'
const HI = 'fn:lib/greet.ts::greet:0'
const BYE = 'fn:lib/greet.ts::bye:0'

function lines(prompt: string | undefined): string[] {
  return (prompt ?? '').split('\n').filter((line) => line.startsWith('- '))
}

describe('briefRequest', () => {
  it('names the skill, the file and only the symbols that need a brief', () => {
    const request = briefRequest(GREET, { [FILE]: STALE, [HI]: MISSING, [BYE]: CURRENT }, [FILE, HI, BYE])
    expect(request).toMatchObject({ count: 2, covered: 2, keys: ['file:lib/greet.ts'] })
    expect(request?.prompt).toContain('.carbon/skills/initialize/SKILL.md')
    expect(lines(request?.prompt)).toEqual(['- File "lib/greet.ts": the file itself and the symbol "greet"'])
    expect(request?.prompt).not.toContain('Old words')
  })

  it('has the agent say when its copy of the project is older than the request', () => {
    const prompt = briefRequest(GREET, { [FILE]: STALE }, [FILE])?.prompt
    expect(prompt).toContain('missing in your folder, or the briefs listed for it are already current there')
    expect(prompt).toContain('asking again in a new chat')
  })

  it('names a feature and a capability with their member files', () => {
    const graph = graphOf([fileNode('b.ts'), fileNode('a.ts'), symbolNode('a.ts', 'one')])
    const request = briefRequest(graph, { 'feat:pages:blog': MISSING, 'cap:pages': STALE }, ['feat:pages:blog', 'cap:pages'])
    expect(lines(request?.prompt)).toEqual([
      '- Feature "feat:pages:blog", with the members "a.ts", "b.ts"',
      '- Capability "cap:pages", with the members "a.ts", "b.ts"'
    ])
  })

  it('leaves out briefs that are current, edited by a person, or not readable', () => {
    const briefs = { [FILE]: CURRENT, [HI]: { ...STALE, edited: true as const }, [BYE]: { ...MISSING, blocked: true as const } }
    expect(briefRequest(GREET, briefs, [FILE, HI, BYE])).toBeNull()
    expect(briefRequest(GREET, {}, [FILE])).toBeNull()
  })

  it('leaves out what git ignores', () => {
    const briefs = { [FILE]: { ...MISSING, ignored: true as const }, [HI]: MISSING }
    expect(lines(briefRequest(GREET, briefs, [FILE, HI])?.prompt)).toEqual(['- File "lib/greet.ts": the symbol "greet"'])
  })

  it('never asks for files that the skills do not describe', () => {
    const graph = graphOf([fileNode('logo.png'), fileNode('data.json'), fileNode('site.css')])
    const ids = graph.nodes.map((node) => node.id)
    const request = briefRequest(graph, Object.fromEntries(ids.map((id) => [id, MISSING])), ids)
    expect(request?.keys).toEqual(['file:site.css'])
  })

  it('takes 20 files in the given order, and the next ones when asked again', () => {
    const graph = graphOf(Array.from({ length: 25 }, (_, index) => fileNode(`f${String(index).padStart(2, '0')}.ts`)))
    const briefs = Object.fromEntries(graph.nodes.map((node) => [node.id, MISSING]))
    const ids = ['file:f24.ts', ...graph.nodes.map((node) => node.id)]
    const first = briefRequest(graph, briefs, ids)
    expect(first).toMatchObject({ count: 25, covered: MAX_REQUEST_FILES })
    expect(first?.keys.slice(0, 2)).toEqual(['file:f24.ts', 'file:f00.ts'])
    expect(lines(first?.prompt)).toHaveLength(20)

    const second = briefRequest(graph, briefs, ids, new Set(first?.keys))
    // The ones that were asked for do not fill it up, because their briefs can be waiting for the Accept.
    expect(second?.keys).toEqual(['file:f19.ts', 'file:f20.ts', 'file:f21.ts', 'file:f22.ts', 'file:f23.ts'])
    expect(second).toMatchObject({ count: 25, covered: 5 })
    expect(second?.pending).toHaveLength(25)

    const third = briefRequest(graph, briefs, ids, new Set([...(first?.keys ?? []), ...(second?.keys ?? [])]))
    expect(third?.keys).toEqual(first?.keys)
  })

  it('writes a name so that it cannot pass for a line of the request', () => {
    const graph = graphOf([fileNode('a\n- File "b.ts".ts')])
    const id = graph.nodes[0]!.id
    expect(lines(briefRequest(graph, { [id]: MISSING }, [id])?.prompt)).toEqual([
      '- File "a\\n- File \\"b.ts\\".ts": the file itself'
    ])
  })
})
