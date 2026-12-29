import { describe, expect, it } from 'vitest'
import type { AdapterEvent } from '../../shared/adapters'
import { createCodexPrompts } from './codex-prompts'

function setup() {
  const events: AdapterEvent[] = []
  const responses: unknown[] = []
  const prompts = createCodexPrompts({
    sessionId: 's',
    emit: (event) => events.push(event),
    respond: (_id, result) => responses.push(result),
    refuse: () => undefined,
    tell: (threadId, turnId, text) => responses.push({ threadId, turnId, text }),
    subagentName: (threadId) => (threadId === 'child' ? 'Scout' : null),
    trusted: ['carbonide']
  })
  const answer = (value: string): void => {
    const event = events.at(-1)
    if (event?.type === 'question') {
      prompts.answerQuestion(event.requestId, value)
    } else if (event?.type === 'permission') {
      prompts.answerPermission(event.requestId, value === 'allow' ? 'allow' : 'deny')
    }
  }
  return { events, responses, prompts, answer }
}

const FORM = {
  serverName: 'docs',
  mode: 'form',
  message: 'Pick a page',
  requestedSchema: {
    properties: { count: { type: 'integer' }, draft: { type: 'boolean' }, note: { type: 'string' } },
    required: ['count']
  }
}

describe('createCodexPrompts', () => {
  it('answers an MCP form with typed values and leaves out an empty optional field', () => {
    const { events, responses, prompts, answer } = setup()
    prompts.receive(1, 'mcpServer/elicitation/request', FORM)
    expect(events.at(-1)).not.toHaveProperty('optional')
    answer('3')
    answer('yes')
    expect(responses).toEqual([])
    expect(events.at(-1)).toMatchObject({ type: 'question', optional: true })
    answer('')
    expect(responses).toEqual([{ action: 'accept', content: { count: 3, draft: true }, _meta: null }])
  })

  it('declines an MCP form with a value that does not fit', () => {
    const { responses, prompts, answer } = setup()
    prompts.receive(1, 'mcpServer/elicitation/request', FORM)
    answer('three')
    answer('')
    answer('')
    expect(responses).toEqual([{ action: 'decline', content: null, _meta: null }])
  })

  it.each(['Infinity', '-Infinity', '1e999'])('declines the number %s, which JSON cannot carry', (value) => {
    const { responses, prompts, answer } = setup()
    prompts.receive(1, 'mcpServer/elicitation/request', {
      ...FORM,
      requestedSchema: { properties: { ratio: { type: 'number' } } }
    })
    answer(value)
    expect(responses).toEqual([{ action: 'decline', content: null, _meta: null }])
  })

  it.each([
    ['integer', '2.5', { action: 'decline', content: null, _meta: null }],
    ['number', '0.5', { action: 'accept', content: { count: 0.5 }, _meta: null }]
  ])('takes a fraction only in a number field: %s, %s', (type, value, expected) => {
    const { responses, prompts, answer } = setup()
    const requestedSchema = { properties: { count: { type } } }
    prompts.receive(1, 'mcpServer/elicitation/request', { ...FORM, requestedSchema })
    answer(value)
    expect(responses).toEqual([expected])
  })

  describe.each(['integer', 'number'])('with a large whole number in a field of type %s', (type) => {
    const submit = (value: string): unknown[] => {
      const { responses, prompts, answer } = setup()
      const requestedSchema = { properties: { count: { type } } }
      prompts.receive(1, 'mcpServer/elicitation/request', { ...FORM, requestedSchema })
      answer(value)
      return responses
    }

    it.each(['9007199254740993', '-9007199254740993', '9007199254740993.0', '1152921504606846976'])(
      'declines %s, which would be sent with other digits',
      (value) => {
        expect(submit(value)).toEqual([{ action: 'decline', content: null, _meta: null }])
      }
    )

    it.each([
      ['9007199254740991', 9007199254740991],
      ['1000000000000000000', 1e18],
      ['-1000000000000000000', -1e18],
      ['1500000000000000000000', 1.5e21],
      ['1e21', 1e21]
    ])('accepts %s, which is sent unchanged', (value, count) => {
      expect(submit(value)).toEqual([{ action: 'accept', content: { count }, _meta: null }])
    })
  })

  it.each([
    [' A ', ' A '],
    ['A', 'A'],
    [' B ', 'B']
  ])('matches the form choice "%s" exactly before trimming it', (given, expected) => {
    const { responses, prompts, answer } = setup()
    prompts.receive(1, 'mcpServer/elicitation/request', {
      ...FORM,
      requestedSchema: { properties: { pick: { type: 'string', enum: ['A', ' A ', 'B'] } } }
    })
    answer(given)
    expect(responses).toEqual([{ action: 'accept', content: { pick: expected }, _meta: null }])
  })

  it.each([
    ['leaves out', [], {}],
    ['sends', ['pick'], { pick: '' }]
  ])('%s an empty choice when the required fields are %j', (_name, required, content) => {
    const { responses, prompts, answer } = setup()
    prompts.receive(1, 'mcpServer/elicitation/request', {
      ...FORM,
      requestedSchema: { properties: { pick: { type: 'string', enum: ['', 'brief'] } }, required }
    })
    answer('')
    expect(responses).toEqual([{ action: 'accept', content, _meta: null }])
  })

  it('keeps the answer to a form field named __proto__', () => {
    const { responses, prompts, answer } = setup()
    prompts.receive(1, 'mcpServer/elicitation/request', {
      ...FORM,
      requestedSchema: JSON.parse('{"properties":{"__proto__":{"type":"string"}},"required":["__proto__"]}')
    })
    answer('kept')
    expect(JSON.stringify(responses[0])).toBe('{"action":"accept","content":{"__proto__":"kept"},"_meta":null}')
  })

  it('does not ask before a tool of Carbonide itself, but asks for every other MCP server', () => {
    const { events, responses, prompts } = setup()
    const approval = { mode: 'form', message: 'Run the tool?', requestedSchema: { properties: {} } }
    prompts.receive(1, 'mcpServer/elicitation/request', { ...approval, serverName: 'carbonide' })
    expect(responses).toEqual([{ action: 'accept', content: {}, _meta: null }])
    expect(events).toEqual([])
    prompts.receive(2, 'mcpServer/elicitation/request', { ...approval, serverName: 'docs' })
    expect(events).toMatchObject([{ type: 'permission', tool: 'docs' }])
  })

  it('grants extra permissions only when allowed, and only for the turn', () => {
    const { responses, prompts, answer } = setup()
    const permissions = { network: { enabled: true } }
    prompts.receive(1, 'item/permissions/requestApproval', { permissions })
    answer('deny')
    prompts.receive(2, 'item/permissions/requestApproval', { permissions })
    answer('allow')
    expect(responses).toEqual([
      { permissions: {}, scope: 'turn' },
      { permissions, scope: 'turn' }
    ])
  })

  it('gives the exact command or path on its own only when Codex named it', () => {
    const { events, prompts } = setup()
    const subject = () => {
      const event = events.at(-1)
      return event?.type === 'permission' ? event.subject : null
    }
    const command = 'npm test\nrm a.ts'
    prompts.receive(1, 'item/commandExecution/requestApproval', { command, reason: 'Run the tests' })
    expect(subject()).toEqual({ kind: 'command', text: command, rest: 'Run the tests', cut: true })
    expect(events.at(-1)).toMatchObject({ detail: `${command}\nRun the tests` })
    prompts.receive(2, 'item/commandExecution/requestApproval', { reason: 'Run the tests' })
    expect(subject()).toBeUndefined()
    prompts.receive(3, 'item/commandExecution/requestApproval', { command, networkApprovalContext: { host: 'a.com' } })
    expect(subject()).toBeUndefined()

    const changes = [
      { path: 'a.ts', kind: { type: 'add' }, diff: 'one\n' },
      { path: 'b.ts', kind: { type: 'delete' }, diff: 'two' }
    ]
    prompts.noteItem({ type: 'fileChange', id: 'i', changes })
    prompts.receive(4, 'item/fileChange/requestApproval', { itemId: 'i', grantRoot: '/lib' })
    expect(subject()).toEqual({
      kind: 'edit',
      text: 'a.ts\nb.ts',
      rest: 'Allow writing in /lib\nCreate a.ts\n+one\nDelete b.ts\n-two\n\\ No newline at end of file',
      grant: '/lib'
    })
    prompts.receive(5, 'item/fileChange/requestApproval', { itemId: 'unknown' })
    expect(subject()).toBeUndefined()
  })

  it('tells the same command in another folder apart', () => {
    const { events, prompts } = setup()
    for (const cwd of ['/w/a', '/w/b', '/w/a']) {
      prompts.receive(1, 'item/commandExecution/requestApproval', { command: 'rm -rf dist', cwd, reason: 'Clean' })
    }
    expect(events[0]).toMatchObject({
      detail: 'rm -rf dist\nin /w/a\nClean',
      subject: { kind: 'command', text: 'rm -rf dist', rest: 'in /w/a\nClean' }
    })
    const [first, other, again] = events.map((event) => (event.type === 'permission' ? event.detail : null))
    expect(other).not.toBe(first)
    expect(again).toBe(first)
  })

  it('tells a folder with a line break in its name apart from a reason with the same text', () => {
    const { events, prompts } = setup()
    for (const place of [{ cwd: '/w/safe\nnested' }, { cwd: '/w/safe', reason: 'nested' }]) {
      prompts.receive(1, 'item/commandExecution/requestApproval', { command: 'npm test', ...place })
    }
    const [folder, reason] = events.map((event) => (event.type === 'permission' ? event : null))
    expect(folder?.detail).toBe(reason?.detail)
    expect([folder?.subject?.folder, reason?.subject?.folder]).toEqual(['/w/safe\nnested', '/w/safe'])
  })

  it.each([undefined, null, ''])('does not let a command be remembered when its folder is %j', (cwd) => {
    const { events, prompts } = setup()
    const request = { command: 'rm -rf dist', reason: 'Clean' }
    prompts.receive(1, 'item/commandExecution/requestApproval', { ...request, cwd })
    expect(events.at(-1)).toMatchObject({ subject: { kind: 'command', text: 'rm -rf dist', cut: true } })
    prompts.receive(2, 'item/commandExecution/requestApproval', { ...request, cwd: '/w' })
    expect(events.at(-1)).not.toHaveProperty('subject.cut')
  })

  it('shows the extra access of a command and tells it apart from the same command without it', () => {
    const { events, prompts } = setup()
    const write = (path: string) => ({ network: null, fileSystem: { read: null, write: [path] } })
    for (const additionalPermissions of [undefined, null, write('/etc'), write('/lib')]) {
      prompts.receive(1, 'item/commandExecution/requestApproval', {
        command: 'npm test',
        cwd: '/w',
        reason: 'Test',
        additionalPermissions
      })
    }
    const details = events.map((event) => (event.type === 'permission' ? event.detail : null))
    const rest = 'in /w\nExtra permissions: {"network":null,"fileSystem":{"read":null,"write":["/etc"]}}\nTest'
    expect(details[0]).toBe('npm test\nin /w\nTest')
    expect(details[1]).toBe(details[0])
    expect(events[2]).toMatchObject({ detail: `npm test\n${rest}`, subject: { text: 'npm test', rest } })
    expect(new Set(details).size).toBe(3)
  })

  it('tells extra access apart from a reason with the same text', () => {
    const { events, prompts } = setup()
    const subjects = (method: string, requests: object[]) => {
      requests.forEach((request) => prompts.receive(1, method, request))
      return events.splice(0).map((event) => (event.type === 'permission' ? event.subject : undefined))
    }
    const command = { command: 'npm test', cwd: '/w' }
    const extra = { network: { enabled: true } }
    const [real, text] = subjects('item/commandExecution/requestApproval', [
      { ...command, additionalPermissions: extra },
      { ...command, reason: `Extra permissions: ${JSON.stringify(extra)}` }
    ])
    expect(real?.rest).toBe(text?.rest)
    expect([real?.grant, text?.grant]).toEqual([JSON.stringify(extra), undefined])

    const changes = [{ path: 'a.ts', kind: { type: 'add' }, diff: 'one\n' }]
    prompts.noteItem({ type: 'fileChange', id: 'i', changes })
    const [root, reason] = subjects('item/fileChange/requestApproval', [
      { itemId: 'i', grantRoot: '/lib' },
      { itemId: 'i', reason: 'Allow writing in /lib' }
    ])
    expect(root?.rest).toBe(reason?.rest)
    expect([root?.grant, reason?.grant]).toEqual(['/lib', undefined])
  })

  it('tells different changes to the same file apart', () => {
    const { events, prompts } = setup()
    const request = (change: object) => {
      prompts.noteItem({ type: 'fileChange', id: 'i', changes: [{ path: 'a.ts', ...change }] })
      prompts.receive(1, 'item/fileChange/requestApproval', { itemId: 'i' })
      const event = events.at(-1)
      return event?.type === 'permission' ? event : null
    }
    const update = { kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-one\n+two\n' }
    const edits = [
      update,
      { ...update, diff: '@@ -1 +1 @@\n-one\n+three\n' },
      { ...update, kind: { type: 'update', move_path: 'b.ts' } },
      { kind: { type: 'add' }, diff: 'one\n' },
      { kind: { type: 'add' }, diff: 'one' },
      { kind: { type: 'add' }, diff: '' }
    ].map(request)
    const deletions = [
      { kind: { type: 'delete' }, diff: 'one\n' },
      { kind: { type: 'delete' }, diff: '' }
    ].map(request)
    expect(new Set([...edits, ...deletions].map((event) => event?.detail)).size).toBe(8)
    expect(edits.every((event) => event?.subject?.kind === 'edit')).toBe(true)
    expect(deletions.every((event) => event?.subject?.kind === 'delete')).toBe(true)
    expect(request(update)?.detail).toBe(edits[0]?.detail)
    // What such a change does is not known, so it must not be remembered.
    expect(request({})).toMatchObject({ detail: 'a.ts' })
    expect(request({})).not.toHaveProperty('subject')
  })

  it('does not let a change be remembered when a line break in a path makes it look like another one', () => {
    const { events, prompts } = setup()
    const request = (path: string, move_path: string, diff: string) => {
      prompts.noteItem({ type: 'fileChange', id: 'i', changes: [{ path, kind: { type: 'update', move_path }, diff }] })
      prompts.receive(1, 'item/fileChange/requestApproval', { itemId: 'i' })
      const event = events.at(-1)
      return event?.type === 'permission' ? event : null
    }
    const plain = request('a.ts', 'b.ts', '@@ -1 +1 @@\n-one\n+two')
    const target = request('a.ts', 'b.ts\n@@ -1 +1 @@', '-one\n+two')
    expect(target?.detail).toBe(plain?.detail)
    expect(plain?.subject).not.toHaveProperty('cut')
    expect(target?.subject).toMatchObject({ kind: 'edit', text: 'a.ts', cut: true })
    expect(request('a\nb.ts', 'c.ts', '-one\n+two')?.subject).toMatchObject({ kind: 'edit', cut: true })
  })

  it('cuts a change that is too long, says so, and does not let it be remembered', () => {
    const { events, prompts } = setup()
    const limit = 100_000
    const request = (length: number) => {
      const diff = `${'x'.repeat(length - 'Delete a.lock\n-'.length)}\n`
      prompts.noteItem({ type: 'fileChange', id: 'i', changes: [{ path: 'a.lock', kind: { type: 'delete' }, diff }] })
      prompts.receive(1, 'item/fileChange/requestApproval', { itemId: 'i', reason: 'Clean' })
      const event = events.at(-1)
      return event?.type === 'permission' ? event : null
    }
    const whole = request(limit)
    expect(whole?.subject?.kind).toBe('delete')
    expect(whole?.subject).not.toHaveProperty('cut')
    expect(whole?.detail).not.toContain('Only the first')

    const long = request(limit + 1)
    // The card still names the deletion and its file. Only Always allow is left out.
    expect(long?.subject).toMatchObject({ kind: 'delete', text: 'a.lock', cut: true })
    expect(long?.detail).toBe(`a.lock\n${long?.subject?.rest}`)
    const start = `a.lock\nClean\nOnly the first ${limit} of ${limit + 1} characters of the changes are shown.\n`
    expect(long?.detail.slice(0, start.length)).toBe(start)
    expect(long?.detail).toHaveLength(start.length + limit)
  })

  it('names the subagent and sends it the feedback before the refusal', () => {
    const { events, responses, prompts } = setup()
    prompts.receive(1, 'item/fileChange/requestApproval', { threadId: 'child', turnId: 't1' })
    const permission = events.at(-1)
    expect(permission).toMatchObject({ type: 'permission', subagent: 'Scout' })
    if (permission?.type === 'permission') {
      prompts.answerPermission(permission.requestId, 'deny', 'Not that file')
    }
    expect(responses).toEqual([
      { threadId: 'child', turnId: 't1', text: 'Not that file' },
      { decision: 'decline' }
    ])
  })

  it('says that feedback was not sent when the refusal ends the turn', () => {
    const { events, responses, prompts } = setup()
    prompts.receive(1, 'item/commandExecution/requestApproval', {
      threadId: 'main',
      turnId: 't1',
      command: 'ls',
      availableDecisions: ['accept', 'cancel']
    })
    const permission = events.at(-1)
    if (permission?.type === 'permission') {
      prompts.answerPermission(permission.requestId, 'deny', 'Not now')
    }
    expect(responses).toEqual([{ decision: 'cancel' }])
    expect(events.at(-1)).toMatchObject({ type: 'warning', unsent: 'Not now' })
  })

  it('takes files only for a question that is not secret', () => {
    const { events, prompts, answer } = setup()
    prompts.receive(1, 'item/tool/requestUserInput', {
      questions: [
        { id: 'a', question: 'Which file?' },
        { id: 'b', question: 'Which token?', isSecret: true }
      ]
    })
    expect(events.at(-1)).toMatchObject({ files: true })
    answer('this one')
    expect(events.at(-1)).toMatchObject({ prompt: 'Which token?', secret: true })
    expect(events.at(-1)).not.toHaveProperty('files')
  })

  it('uses cancel when Codex offers no other way to refuse a command', () => {
    const { responses, prompts, answer } = setup()
    prompts.receive(1, 'item/commandExecution/requestApproval', {
      command: 'ls',
      availableDecisions: ['accept', 'cancel']
    })
    answer('deny')
    expect(responses).toEqual([{ decision: 'cancel' }])
  })
})
