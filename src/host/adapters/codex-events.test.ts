import { describe, expect, it } from 'vitest'
import { itemEvents, usagePause } from './codex-events'

describe('usagePause', () => {
  it('waits for the last window that is used up', () => {
    const limits = { primary: { usedPercent: 100, resetsAt: 10 }, secondary: { usedPercent: 100, resetsAt: 20 } }
    expect(usagePause(limits)).toEqual({ resetsAt: 20 })
    expect(usagePause({ ...limits, secondary: { usedPercent: 40, resetsAt: 20 } })).toEqual({ resetsAt: 10 })
    expect(usagePause({})).toEqual({ resetsAt: null })
  })
})

describe('itemEvents', () => {
  it('reports an image the agent looked at or made', () => {
    const viewed = { id: 'i', type: 'imageView', path: '/tmp/shot.png' }
    const made = { id: 'j', type: 'imageGeneration', savedPath: '/tmp/logo.png' }
    expect(itemEvents('s', viewed, 'completed')).toEqual([{ type: 'media', sessionId: 's', path: '/tmp/shot.png' }])
    expect(itemEvents('s', made, 'completed')).toEqual([{ type: 'media', sessionId: 's', path: '/tmp/logo.png' }])
    expect(itemEvents('s', { ...made, savedPath: null }, 'completed')).toEqual([])
  })

  const ended = { type: 'tool.ended', sessionId: 's', callId: 'i' }

  it('reports the output and exit code of a command', () => {
    const item = { id: 'i', type: 'commandExecution', status: 'failed', aggregatedOutput: 'boom', exitCode: 2 }
    expect(itemEvents('s', item, 'completed')).toEqual([{ ...ended, status: 'error', output: 'boom', exitCode: 2 }])
  })

  it('reports what a file change did as a diff', () => {
    const changes = [
      { path: 'new.ts', kind: { type: 'add' }, diff: 'one\ntwo\n' },
      { path: 'old.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-one\n+two\n' }
    ]
    expect(itemEvents('s', { id: 'i', type: 'fileChange', status: 'completed', changes }, 'completed')).toEqual([
      { ...ended, status: 'completed', diff: '--- new.ts\n@@ -0,0 +1,2 @@\n+one\n+two\n--- old.ts\n@@ -1 +1 @@\n-one\n+two' }
    ])
  })

  it('marks every line of a new or deleted file that looks like a diff, and keeps spaces at the end', () => {
    const changes = [
      { path: 'new.patch', kind: { type: 'add' }, diff: '@@ -1 +1 @@\n+two\n' },
      { path: 'old.patch', kind: 'delete', diff: '@@ one\n' },
      { path: 'a.md', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-one\n+one  \n' }
    ]
    const diff = [
      '--- new.patch\n@@ -0,0 +1,2 @@\n+@@ -1 +1 @@\n++two',
      '--- old.patch\n@@ -1,1 +0,0 @@\n-@@ one',
      '--- a.md\n@@ -1 +1 @@\n-one\n+one  '
    ].join('\n')
    expect(itemEvents('s', { id: 'i', type: 'fileChange', status: 'completed', changes }, 'completed')).toEqual([
      { ...ended, status: 'completed', diff }
    ])
  })

  it('gives a deleted file its size, so that a comment in it does not look like the next file', () => {
    const changes = [
      { path: 'a.sql', kind: { type: 'delete' }, diff: '-- create users\nCREATE TABLE users();\n-- done\n' },
      { path: 'b.sql', kind: { type: 'delete' }, diff: '-- only\n' }
    ]
    const diff = [
      '--- a.sql\n@@ -1,3 +0,0 @@\n--- create users\n-CREATE TABLE users();\n--- done',
      '--- b.sql\n@@ -1,1 +0,0 @@\n--- only'
    ].join('\n')
    expect(itemEvents('s', { id: 'i', type: 'fileChange', status: 'completed', changes }, 'completed')).toEqual([
      { ...ended, status: 'completed', diff }
    ])
  })

  it('reports an MCP result and error', () => {
    const item = { id: 'i', type: 'mcpToolCall', status: 'completed', result: { content: [{ text: 'found' }] } }
    expect(itemEvents('s', item, 'completed')).toEqual([
      { ...ended, status: 'completed', output: 'found', result: { content: [{ text: 'found' }] } }
    ])
    const failed = { id: 'i', type: 'mcpToolCall', status: 'failed', error: { message: 'offline' } }
    expect(itemEvents('s', failed, 'completed')).toEqual([{ ...ended, status: 'error', output: 'offline' }])
  })

  it('names the search when Codex knows it only at the end', () => {
    expect(itemEvents('s', { id: 'i', type: 'webSearch', query: 'vite' }, 'completed')).toEqual([
      { type: 'tool', sessionId: 's', callId: 'i', name: 'Web search', target: 'vite' },
      { ...ended, status: 'completed' }
    ])
  })

  it.each([
    ['started', 'running'],
    ['interacted', 'running'],
    ['completed', 'completed'],
    ['interrupted', 'stopped']
  ])('reports %s subagent activity as %s', (kind, status) => {
    const item = { id: 'i', type: 'subAgentActivity', kind, agentThreadId: 'child' }
    expect(itemEvents('s', item, 'completed')).toEqual([
      { type: 'subagent', sessionId: 's', subagentId: 'child', status, description: null }
    ])
  })
})
