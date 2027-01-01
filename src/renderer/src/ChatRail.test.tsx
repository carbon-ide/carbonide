import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PERMISSION_MODES, PERMISSION_MODE_LABELS } from '../../shared/adapters'
import { TOO_MANY_FILES, type ChatAgent, type ChatResult } from '../../shared/chat'
import { EMPTY_THREAD_STORE } from '../../shared/threads'
import { useStopKey } from './ChatRail'
import { lines, log, setupRail, type RailOptions, type Unsent } from './threads/rail.fixture'
import { Dialog } from './ui'
import { OWN_ESCAPE } from './ui/overlay'

const FAKE_AGENT: ChatAgent = {
  provider: 'claude',
  label: 'Claude',
  permissionModes: [...PERMISSION_MODES],
  resume: true
}

const setup = (root: string | null = '/tmp/one', options: RailOptions = {}) => setupRail(root, undefined, options)

describe('the chat rail', () => {
  it('sends a turn, shows the text as it streams, and can send again when it ends', async () => {
    const { api, send, emit } = await setup()
    const chatId = await send('Explain the Pages node')
    expect(api.send).toHaveBeenCalledWith({
      chatId,
      root: '/tmp/one',
      folder: null,
      prompt: 'Explain the Pages node',
      permissionMode: 'supervised',
      delegates: true
    })
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument()

    emit(chatId, { type: 'text', text: 'It lists ' })
    emit(chatId, { type: 'text', text: 'the routes.' })
    expect(lines()).toEqual(['Explain the Pages node', 'It lists the routes.'])
    emit(chatId, { type: 'tool', name: 'Read', target: 'app/page.tsx' })
    emit(chatId, { type: 'text', text: 'Next.' })
    expect(lines()).toEqual(['Explain the Pages node', 'It lists the routes.', 'Next.'])

    emit(chatId, { type: 'session.ended', reason: 'completed' })
    expect(await send('And API?')).toBe(chatId)
  })

  it('stops the turn and waits for it to end', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    await user.click(screen.getByRole('button', { name: 'Stop turn' }))
    expect(api.stop).toHaveBeenCalledWith(chatId)
    expect(screen.getByRole('button', { name: 'Stopping' })).toBeDisabled()
    emit(chatId, { type: 'session.ended', reason: 'cancelled' })
    expect(lines()).toEqual(['Work', 'Stopped.'])
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
  })

  it('answers a permission request and a question', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'npm test' })
    const permission = screen.getByRole('region', { name: 'Permission request' })
    expect(permission).toHaveTextContent('npm test')
    await user.click(within(permission).getByRole('button', { name: 'Allow once' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'p1', decision: 'allow' })
    expect(permission).not.toBeInTheDocument()

    emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Which file?', secret: true })
    await user.type(screen.getByLabelText('Your answer'), 'a.ts')
    expect(screen.getByLabelText('Your answer')).toHaveAttribute('type', 'password')
    await user.click(screen.getByRole('button', { name: 'Answer' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'q1', answer: 'a.ts' })

    emit(chatId, { type: 'permission', requestId: 'p2', tool: 'Bash', detail: 'ls' })
    emit(chatId, { type: 'request.resolved', requestId: 'p2' })
    expect(screen.queryByRole('region', { name: 'Permission request' })).not.toBeInTheDocument()
  })

  it('shows a long command in full, with everything else that is approved', async () => {
    const { send, emit } = await setup()
    const chatId = await send('Work')
    const text = `cat <<'END' > notes.md\n${'A line of the file. '.repeat(400)}\nEND\nrm -rf build`
    emit(chatId, {
      type: 'permission',
      requestId: 'p1',
      tool: 'Bash',
      detail: `${text}\nrun_in_background: true`,
      subject: { kind: 'command', text, rest: 'run_in_background: true' }
    })
    const card = screen.getByRole('region', { name: 'Permission request' })
    expect(within(card).getByRole('heading')).toHaveTextContent('Allow this command?')
    const command = card.querySelector('.chat-rail__subject--command')!
    expect(command.textContent).toBe(text)
    // Nothing cuts it, or puts a part of it out of sight.
    expect(command.closest('details, [hidden]')).toBeNull()
    const css = readFileSync(join(import.meta.dirname, 'styles.css'), 'utf8')
    const rules = [...css.matchAll(/\n\.chat-rail__subject[^{]*\{([^}]*)\}/g)].map(([, rule]) => rule).join('')
    expect(rules).toContain('white-space: pre-wrap')
    expect(rules).not.toMatch(/max-height|overflow:|ellipsis|line-clamp/)
    expect(within(card).getByText('run_in_background: true')).toHaveClass('chat-rail__detail--whole')
    expect(css).toMatch(/\n\.chat-rail__detail--whole \{[^}]*max-height: none;/)
    expect(within(card).getByText('Carbonide cannot tell what this command changes')).toBeInTheDocument()
    expect(within(card).getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Deny',
      'Always allow',
      'Allow once'
    ])
  })

  it('does not ask again about a request with Always allow, but about every other one', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    const ask = (requestId: string, text: string): void =>
      emit(chatId, {
        type: 'permission',
        requestId,
        tool: 'Bash',
        detail: text,
        subject: { kind: 'command', text, rest: '' }
      })
    ask('p1', 'npm install date-fns')
    expect(screen.getByText(/^Changes package\.json and .* can run their scripts$/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Always allow' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'p1', decision: 'allow' })
    ask('p2', 'npm install date-fns')
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'p2', decision: 'allow' })
    expect(screen.queryByRole('region', { name: 'Permission request' })).not.toBeInTheDocument()

    ask('p3', 'npm install date-fns-tz')
    expect(screen.getByRole('region', { name: 'Permission request' })).toBeInTheDocument()
    expect(api.answer).toHaveBeenCalledTimes(2)
  })

  it('keeps a request until its answer is accepted, and sends one answer at a time', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    let settle: ((result: ChatResult) => void) | undefined
    api.answer.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve
      })
    )
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'npm test' })
    const allow = screen.getByRole('button', { name: 'Allow once' })
    await user.click(allow)
    await user.click(allow)
    expect(api.answer).toHaveBeenCalledOnce()
    await act(async () => settle?.({ ok: false, error: 'The agent is still starting.' }))
    expect(lines()).toContain('The agent is still starting.')

    await user.click(allow)
    expect(api.answer).toHaveBeenCalledTimes(2)
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'p1', decision: 'allow' })
    expect(allow).not.toBeInTheDocument()
  })

  it('disables a request card, and nothing else, until the host replies to its answer', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    let settle: ((result: ChatResult) => void) | undefined
    api.answer.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve
      })
    )
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'npm test' })
    const first = within(screen.getByRole('region', { name: 'Permission request' }))
    emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Which file?', optional: true })
    const second = within(screen.getByRole('region', { name: 'Question from the agent' }))
    await user.click(first.getByRole('button', { name: 'Allow once' }))
    expect(first.getByRole('button', { name: 'Allow once' })).toBeDisabled()
    expect(first.getByRole('button', { name: 'Deny' })).toBeDisabled()
    expect(second.getByRole('button', { name: 'Answer' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Stop turn' })).toBeEnabled()

    await act(async () => settle?.({ ok: false, error: 'The agent is still starting.' }))
    expect(first.getByRole('button', { name: 'Allow once' })).toBeEnabled()
    await user.click(first.getByRole('button', { name: 'Deny' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'p1', decision: 'deny' })
    expect(screen.queryByRole('region', { name: 'Permission request' })).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Question from the agent' })).toBeInTheDocument()
  })

  it.each([true, false])('enables a question again when its answer fails (several choices: %s)', async (multiSelect) => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    let fail: ((error: Error) => void) | undefined
    api.answer.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject
      })
    )
    const options = ['Unit', 'E2E'].map((label) => ({ label, description: '' }))
    emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Which checks?', options, multiSelect })
    const field = screen.getByLabelText('Your answer')
    const controls = [
      ...screen.getAllByRole(multiSelect ? 'checkbox' : 'button', { name: /Unit|E2E/ }),
      field,
      screen.getByRole('button', { name: 'Answer' })
    ]
    expect(controls).toHaveLength(4)
    await user.type(field, 'Types{Enter}')
    for (const control of controls) {
      expect(control).toBeDisabled()
    }

    await act(async () => fail?.(new Error('The host stopped')))
    expect(lines()).toContain('The host did not answer.')
    for (const control of controls) {
      expect(control).toBeEnabled()
    }
    expect(field).toHaveValue('Types')
  })

  it('collects several choices before it answers, and sends a single choice at once', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    const options = ['Unit', 'E2E', 'Lint'].map((label) => ({ label, description: '' }))
    emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Which checks?', options, multiSelect: true })
    expect(screen.getByRole('button', { name: 'Answer' })).toBeDisabled()
    for (const name of ['Lint', 'E2E', 'Unit', 'E2E']) {
      await user.click(screen.getByRole('checkbox', { name }))
    }
    await user.type(screen.getByLabelText('Your answer'), 'Types')
    expect(api.answer).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Answer' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'q1', answer: 'Unit, Lint, Types' })

    emit(chatId, { type: 'question', requestId: 'q2', prompt: 'Which one?', options, multiSelect: false })
    await user.click(screen.getByRole('button', { name: 'E2E' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'q2', answer: 'E2E' })
  })

  it('takes an empty answer only for an optional question', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Name' })
    expect(screen.getByRole('button', { name: 'Answer' })).toBeDisabled()
    emit(chatId, { type: 'request.resolved', requestId: 'q1' })
    emit(chatId, { type: 'question', requestId: 'q2', prompt: 'Note', optional: true })
    await user.click(screen.getByRole('button', { name: 'Answer' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'q2', answer: '' })
  })

  it('shows a plan written as text as a message of its own, and no progress updates', async () => {
    const { send, emit } = await setup()
    const chatId = await send('Plan it')
    emit(chatId, { type: 'text', text: 'Here is the plan.' })
    emit(chatId, { type: 'plan', explanation: '1. Edit a.ts', steps: [] })
    emit(chatId, { type: 'text', text: 'Shall I start?' })
    emit(chatId, { type: 'plan', explanation: 'Working', steps: [{ step: 'Edit a.ts', status: 'in-progress' }] })
    expect(lines()).toEqual(['Plan it', 'Here is the plan.', '1. Edit a.ts', 'Shall I start?'])
  })

  it('shows why a turn was refused or failed', async () => {
    const { api, send, emit } = await setup()
    api.send.mockResolvedValueOnce({ ok: false, error: 'No agent is ready.' })
    const chatId = await send('Work')
    expect(await screen.findByText('No agent is ready.')).toBeInTheDocument()
    await send('Again')
    emit(chatId, { type: 'session.ended', reason: 'error', error: 'Model overloaded' })
    expect(lines().at(-1)).toBe('Model overloaded')
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
  })

  it('ignores the events and the refusal of the previous project after a switch', async () => {
    const { api, open, send, emit } = await setup()
    let refuse: ((result: ChatResult) => void) | undefined
    api.send.mockReturnValueOnce(
      new Promise((resolve) => {
        refuse = resolve
      })
    )
    const first = await send('Work')
    emit(first, { type: 'text', text: 'Old answer' })
    await open('/tmp/two')
    expect(api.stop).toHaveBeenCalledExactlyOnceWith(first)
    expect(lines()).toEqual([])
    emit(first, { type: 'text', text: 'Late answer' })
    emit(first, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'ls' })
    await act(async () => refuse?.({ ok: false, error: 'Too late' }))
    expect(lines()).toEqual([])

    const second = await send('Hello')
    expect(second).not.toBe(first)
    emit(first, { type: 'session.ended', reason: 'cancelled' })
    expect(lines()).toEqual(['Hello'])
    expect(screen.getByRole('button', { name: 'Stop turn' })).toBeInTheDocument()

    // The first project still has its thread, and its stopped turn adds nothing to it.
    await open('/tmp/one')
    emit(first, { type: 'text', text: 'Late answer' })
    emit(first, { type: 'session.ended', reason: 'cancelled' })
    expect(lines()).toEqual(['Work', 'Old answer', 'Stopped, because the project was closed.'])
  })

  it('reads the threads again when the host forgot them, because the same path can lead to another folder', async () => {
    const { api, store, send, emit, release } = await setup()
    const first = await send('Work')
    emit(first, { type: 'session.ended', reason: 'completed' })
    await release('another-chat')
    expect(lines()).toEqual(['Work'])
    store.load.mockResolvedValueOnce({ key: 'other', store: EMPTY_THREAD_STORE, notices: [], writable: true })
    await release(first)
    expect(store.saved['/tmp/one']?.threads[0]?.items).toHaveLength(1)
    expect(lines()).toEqual([])
    expect(await send('Hello')).not.toBe(first)
    expect(api.send).toHaveBeenLastCalledWith(expect.objectContaining({ root: '/tmp/one', prompt: 'Hello' }))
    expect(lines()).toEqual(['Hello'])
  })

  it('takes no message while no project is open', async () => {
    await setup(null)
    expect(screen.getByLabelText('Message')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })
})

type Rig = Awaited<ReturnType<typeof setup>>

/** One call that worked, one that failed, and a file change that worked. */
function emitCalls({ emit }: Rig, chatId: string): void {
  emit(chatId, { type: 'text', text: 'Looking around.' })
  emit(chatId, { type: 'tool', callId: 'c1', name: 'Grep', target: 'getStaticProps' })
  emit(chatId, { type: 'tool.ended', callId: 'c1', status: 'completed', output: 'two matches' })
  emit(chatId, { type: 'tool', callId: 'c2', name: 'Bash', target: 'npm test' })
  emit(chatId, { type: 'tool.ended', callId: 'c2', status: 'error', output: '1 test failed', exitCode: 1 })
  emit(chatId, { type: 'tool', callId: 'c3', name: 'Edit', target: 'app/page.tsx' })
  emit(chatId, { type: 'tool.ended', callId: 'c3', status: 'completed', diff: '-old line\n+new line' })
}

async function choose(user: Rig['user'], label: string | RegExp, option: string): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: label }))
  await user.click(screen.getByRole('option', { name: option }))
}

describe('the activity log', () => {
  /** The lines of the calls that are on screen. */
  const steps = () => [...log().querySelectorAll('.chat-step')].map((step) => step.textContent?.trim())

  it('has a short line for each call, which opens to its output, exit code and diff', async () => {
    const rig = await setup()
    const { user, send } = rig
    emitCalls(rig, await send('Work'))
    expect(steps()).toEqual([
      'Searched "getStaticProps"  Done',
      'Ran npm test  Failed, exit code 1',
      'Edited page.tsx +1 -1 Done'
    ])
    // The sign says that it went well, so only a failure takes room in the line.
    expect(screen.getAllByText('Done').every((status) => status.classList.contains('ui-visually-hidden'))).toBe(true)
    expect(screen.getByText('Failed, exit code 1')).not.toHaveClass('ui-visually-hidden')
    expect(screen.queryByText('1 test failed')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Ran npm test Failed, exit code 1/ }))
    expect(screen.getByText('1 test failed')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Edited page\.tsx \+1 -1 Done/ }))
    expect(screen.getByText('app/page.tsx')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Open diff' }))
    const dialog = screen.getByRole('dialog', { name: 'File change' })
    expect(within(dialog).getByText('+new line')).toHaveClass('is-added')
    expect(within(dialog).getByText('-old line')).toHaveClass('is-removed')
  })

  it('puts files that were read one after the other into one line, which opens to each of them', async () => {
    const { user, send, emit } = await setup()
    const chatId = await send('Work')
    const read = (callId: string, target: string): void => {
      emit(chatId, { type: 'tool', callId, name: 'Read', target })
      emit(chatId, { type: 'tool.ended', callId, status: 'completed', output: `text of ${target}` })
    }
    read('r1', 'app/page.tsx')
    expect(steps()).toEqual(['Read page.tsx  Done'])
    read('r2', 'lib/greet.ts')
    // The same file again is not another file.
    read('r3', 'lib/greet.ts')
    emit(chatId, { type: 'tool', callId: 'r4', name: 'Read', target: 'lib/posts.ts' })
    expect(steps()).toEqual(['Reading 3 files Running'])
    emit(chatId, { type: 'tool.ended', callId: 'r4', status: 'completed', output: 'text' })
    expect(steps()).toEqual(['Read 3 files Done'])

    emit(chatId, { type: 'tool', callId: 'c', name: 'Bash', target: 'npm test' })
    const output = ' Tests  12 passed (12)'
    emit(chatId, { type: 'tool.ended', callId: 'c', status: 'completed', output, exitCode: 0 })
    read('r5', 'app/layout.tsx')
    expect(steps()).toEqual(['Read 3 files Done', 'Ran npm test 12 passed Done, exit code 0', 'Read layout.tsx  Done'])

    await user.click(screen.getByRole('button', { name: /Read 3 files/ }))
    const files = within(screen.getByRole('list', { name: 'Files' }))
    await user.click(files.getAllByRole('button', { name: /Read greet\.ts/ })[0]!)
    expect(files.getByText('text of lib/greet.ts')).toBeInTheDocument()
  })

  it('shows a file that could not be read on its own, and a long command in full when it opens', async () => {
    const { user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'tool', callId: 'a', name: 'Read', target: 'a.ts' })
    emit(chatId, { type: 'tool.ended', callId: 'a', status: 'completed' })
    emit(chatId, { type: 'tool', callId: 'b', name: 'Read', target: 'b.ts' })
    emit(chatId, { type: 'tool.ended', callId: 'b', status: 'error', output: 'No such file' })
    const command = 'npm test -- --run\nnpm run build'
    emit(chatId, { type: 'tool', callId: 'c', name: 'Bash', target: command })
    expect(steps()).toEqual(['Read a.ts  Done', 'Read b.ts  Failed', 'Running npm test -- --run …  Running'])
    await user.click(within(log()).getByRole('button', { name: /Running npm test/ }))
    expect(log().querySelector('.chat-rail__detail')?.textContent).toBe(command)
  })

  it('has code and quoted text of a reply in the color of strings', async () => {
    const { send, emit } = await setup()
    const chatId = await send('Work')
    const reply = 'It reads "Hello, Ada" from `greet()`, on a 5" screen or an 11" one.'
    emit(chatId, { type: 'text', text: reply })
    expect(lines()).toEqual(['Work', reply])
    const marked = [...log().querySelectorAll('.chat-literal')].map((piece) => piece.textContent)
    expect(marked).toEqual(['"Hello, Ada"', '`greet()`'])
  })

  it('keeps an open diff when more calls follow', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'tool', callId: 'c1', name: 'Edit', target: 'a.ts' })
    emit(chatId, { type: 'tool.ended', callId: 'c1', status: 'completed', diff: '+new line' })
    await user.click(screen.getByRole('button', { name: /Edited a\.ts .*Done/ }))
    await user.click(screen.getByRole('button', { name: 'Open diff' }))
    emit(chatId, { type: 'tool', callId: 'c2', name: 'Bash', target: 'npm test' })
    expect(within(screen.getByRole('dialog', { name: 'File change' })).getByText('+new line')).toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.stop).not.toHaveBeenCalled()
  })

  it('keeps an open diff when its call closes, and Escape right after the dialog does not stop the turn', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'tool', callId: 'c1', name: 'Edit', target: 'a.ts' })
    emit(chatId, { type: 'tool.ended', callId: 'c1', status: 'completed', diff: '+new line' })
    emit(chatId, { type: 'tool', callId: 'c2', name: 'Bash', target: 'npm test' })
    await user.click(screen.getByRole('button', { name: /Edited a\.ts .*Done/ }))
    await user.click(screen.getByRole('button', { name: 'Open diff' }))
    emit(chatId, { type: 'tool.ended', callId: 'c2', status: 'completed', output: 'ok' })
    // The dialog covers the line, so only another event can close it.
    fireEvent.click(within(log()).getByText('a.ts').closest('button')!)
    expect(screen.queryByRole('button', { name: 'Open diff' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'File change' })).toBeInTheDocument()

    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      await user.keyboard('{Escape}')
      expect(api.stop).not.toHaveBeenCalled()
      clock.mockReturnValue(now + 1000)
      await user.keyboard('{Escape}')
      expect(api.stop).toHaveBeenCalledOnce()
    } finally {
      clock.mockRestore()
    }
  })

  it('does not stop the turn while the Escape that closed a diff is still held', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'tool', callId: 'c1', name: 'Edit', target: 'a.ts' })
    emit(chatId, { type: 'tool.ended', callId: 'c1', status: 'completed', diff: '+new line' })
    await user.click(screen.getByRole('button', { name: /Edited a\.ts .*Done/ }))
    await user.click(screen.getByRole('button', { name: 'Open diff' }))

    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      clock.mockReturnValue(now + 1000)
      fireEvent.keyDown(document.body, { key: 'Escape', repeat: true })
      expect(api.stop).not.toHaveBeenCalled()
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(api.stop).toHaveBeenCalledOnce()
    } finally {
      clock.mockRestore()
    }
  })

  it('shows the output of a command while it runs, and closes it when it ends', async () => {
    const { send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'tool', callId: 'c1', name: 'Bash', target: 'npm test' })
    emit(chatId, { type: 'tool.output', callId: 'c1', text: 'first ' })
    emit(chatId, { type: 'tool.output', callId: 'c1', text: 'second' })
    expect(screen.getByText('first second')).toBeInTheDocument()
    emit(chatId, { type: 'tool.ended', callId: 'c1', status: 'completed', output: 'all', exitCode: 0 })
    expect(screen.queryByText('all')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Done, exit code 0/ })).toBeInTheDocument()
  })

  it('shows calls and subagents that still run as stopped when the turn ends', async () => {
    const { send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'subagent', subagentId: 'a', status: 'completed', description: 'Reader' })
    emit(chatId, { type: 'subagent', subagentId: 'b', status: 'running', description: 'Writer' })
    emit(chatId, { type: 'tool', callId: 'c1', name: 'Bash', target: 'npm test' })
    expect(steps()).toEqual(['Subagent Reader Done', 'Subagent Writer Running', 'Running npm test  Running'])
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    expect(steps()).toEqual(['Subagent Reader Done', 'Subagent Writer Stopped', 'Run npm test  Stopped'])
    expect(screen.getAllByText('Stopped').some((status) => status.classList.contains('ui-visually-hidden'))).toBe(false)
  })

  it('streams reasoning open, and closes it when the agent goes on', async () => {
    const { send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'reasoning', text: 'I should ' })
    emit(chatId, { type: 'reasoning', text: 'look first.' })
    expect(screen.getByText('I should look first.')).toBeInTheDocument()
    emit(chatId, { type: 'text', text: 'Here it is.' })
    expect(screen.queryByText('I should look first.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reasoning' })).toHaveAttribute('aria-expanded', 'false')
  })

  it.each(['Hide successful', 'Hide all', 'Zen'])(
    'keeps approvals, questions and errors visible with %s',
    async (display) => {
      const rig = await setup()
      const { user, send, emit } = rig
      const chatId = await send('Work')
      await choose(user, 'Tool calls', display)
      emitCalls(rig, chatId)
      emit(chatId, { type: 'text', text: 'Now I need you.' })
      emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'rm a.ts' })
      emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Which file?' })
      expect(screen.getByRole('region', { name: 'Permission request' })).toBeInTheDocument()
      expect(screen.getByRole('region', { name: 'Question from the agent' })).toBeInTheDocument()
      expect(screen.queryByText('getStaticProps')).not.toBeInTheDocument()
      expect(screen.queryAllByText('npm test')).toHaveLength(display === 'Hide successful' ? 1 : 0)
      expect(screen.queryAllByText('Looking around.')).toHaveLength(display === 'Zen' ? 0 : 1)
      expect(screen.getByText('Now I need you.')).toBeInTheDocument()

      emit(chatId, { type: 'session.ended', reason: 'error', error: 'Model overloaded' })
      expect(screen.getByText('Model overloaded')).toBeInTheDocument()
    }
  )

  it('opens closed parts while Find matches inside them, and then goes back to what the user chose', async () => {
    const rig = await setup()
    const { user, send, emit } = rig
    const chatId = await send('Work')
    emit(chatId, { type: 'reasoning', text: 'I need the matches.' })
    emitCalls(rig, chatId)
    emit(chatId, { type: 'text', text: 'All done.' })
    const reasoning = screen.getByRole('button', { name: 'Reasoning' })
    const call = screen.getByRole('button', { name: /^Searched/ })
    const open = () => [reasoning, call].map((part) => part.getAttribute('aria-expanded') === 'true')
    // The user opens and closes each part, so that it is closed is a choice by now.
    for (const part of [reasoning, call]) {
      await user.click(part)
      await user.click(part)
    }
    expect(open()).toEqual([false, false])

    const find = screen.getByLabelText('Find in chat')
    await user.type(find, 'matches')
    expect(open()).toEqual([true, true])
    expect(log()).toHaveTextContent('I need the matches.')
    expect(log()).toHaveTextContent('two matches')

    // The user can still close a part, and the next search opens it again.
    await user.click(reasoning)
    expect(open()).toEqual([false, true])
    await user.type(find, '.')
    expect(open()).toEqual([true, false])

    await user.clear(find)
    expect(open()).toEqual([false, false])
    await user.click(call)
    await user.type(find, 'two')
    await user.click(call)
    expect(open()).toEqual([false, false])
    await user.clear(find)
    expect(open()).toEqual([false, true])
  })

  it('keeps a completed subagent with Hide successful only when one of its calls failed', async () => {
    const { send, emit } = await setup('/tmp/one', { view: { toolDisplay: 'hide-successful' } })
    const chatId = await send('Work')
    for (const [subagentId, description, status] of [
      ['s1', 'Run the tests', 'error'],
      ['s2', 'Find callers', 'completed']
    ] as const) {
      emit(chatId, { type: 'subagent', subagentId, status: 'running', description })
      emit(chatId, { type: 'tool', callId: subagentId, name: 'Bash', target: 'npm test', subagentId })
      emit(chatId, { type: 'tool.ended', callId: subagentId, status })
      emit(chatId, { type: 'subagent', subagentId, status: 'completed', description })
    }
    expect(screen.getByRole('button', { name: /Subagent Run the tests/ })).toBeInTheDocument()
    expect(screen.queryByText('Find callers')).not.toBeInTheDocument()
  })

  it('reveals hidden messages and calls only while Find matches them', async () => {
    const rig = await setup('/tmp/one', { view: { toolDisplay: 'zen' } })
    const { user, send, emit } = rig
    const chatId = await send('Work')
    emitCalls(rig, chatId)
    emit(chatId, { type: 'text', text: 'All done.' })
    expect(lines()).toEqual(['Work', 'All done.'])

    const find = screen.getByLabelText('Find in chat')
    await user.type(find, 'looking')
    expect(lines()).toEqual(['Work', 'Looking around.', 'All done.'])
    expect(screen.getByText('1 of 1')).toBeInTheDocument()
    await user.clear(find)
    await user.type(find, 'two matches')
    expect(log()).toHaveTextContent('two matches')
    await user.clear(find)
    expect(lines()).toEqual(['Work', 'All done.'])
  })
})

describe('a native subagent', () => {
  async function withSubagent() {
    const rig = await setup()
    const chatId = await rig.send('Work')
    rig.emit(chatId, { type: 'text', text: 'I will ' })
    rig.emit(chatId, { type: 'subagent', subagentId: 'a', status: 'running', description: 'Find callers' })
    rig.emit(chatId, { type: 'text', text: 'Reading b.ts.', subagentId: 'a' })
    rig.emit(chatId, { type: 'tool', callId: 'c1', name: 'Bash', target: 'ls', subagentId: 'a' })
    rig.emit(chatId, { type: 'tool.ended', callId: 'c1', status: 'completed', output: 'b.ts' })
    return { ...rig, chatId }
  }

  it('opens its timeline in the turn, apart from the text of the agent', async () => {
    const { user, emit, chatId } = await withSubagent()
    emit(chatId, { type: 'text', text: 'Waiting ' })
    emit(chatId, { type: 'text', text: 'Two callers.', subagentId: 'a' })
    emit(chatId, { type: 'text', text: 'for it.' })
    expect(lines()).toEqual(['Work', 'I will ', 'Waiting for it.'])

    await user.click(screen.getByRole('button', { name: 'Subagent Find callers Running' }))
    const timeline = within(log()).getByRole('group', { name: 'Timeline of Find callers' })
    expect([...timeline.querySelectorAll('p')].map((line) => line.textContent)).toEqual([
      'Reading b.ts.',
      'Two callers.'
    ])
    expect(within(timeline).getByRole('button', { name: 'Ran ls Done' })).toBeInTheDocument()
  })

  it('drops the blank line before a message that starts a new entry', async () => {
    const { emit, chatId } = await withSubagent()
    emit(chatId, { type: 'text', text: '\n\nWaiting.' })
    expect(lines()).toEqual(['Work', 'I will ', 'Waiting.'])
  })

  it('joins the parts of its text, and drops the blank line only at the start of an entry', async () => {
    const { user, emit, chatId } = await withSubagent()
    for (const text of ['\n\nTwo ', 'callers.', '\n\nOne is a test.']) {
      emit(chatId, { type: 'text', text, subagentId: 'a' })
    }
    await user.click(screen.getByRole('button', { name: 'Subagent Find callers Running' }))
    const timeline = within(log()).getByRole('group', { name: 'Timeline of Find callers' })
    expect([...timeline.querySelectorAll('p')].map((line) => line.textContent)).toEqual([
      'Reading b.ts.',
      'Two callers.\n\nOne is a test.'
    ])
  })

  it('keeps two reasoning items around a call to it apart', async () => {
    const { user, emit, chatId } = await withSubagent()
    emit(chatId, { type: 'reasoning', text: '\n\nWait for the agent.' })
    emit(chatId, { type: 'subagent', subagentId: 'a', status: 'running', description: null })
    emit(chatId, { type: 'reasoning', text: '\n\nCheck the result.' })
    emit(chatId, { type: 'text', text: 'Done.' })
    await user.click(screen.getByRole('button', { name: 'Reasoning' }))
    expect(screen.getByText(/Wait for the agent/).textContent).toBe('Wait for the agent.\n\nCheck the result.')
  })

  it('opens beside the thread or in the main view, and takes no messages', async () => {
    const { user, emit, chatId } = await withSubagent()
    await user.click(screen.getByRole('button', { name: /Subagent Find callers/ }))
    await user.click(screen.getByRole('button', { name: 'Open subagent' }))
    const pane = screen.getByRole('region', { name: 'Subagent' })
    expect(pane).toHaveTextContent('Reading b.ts.')
    expect(within(pane).queryByRole('textbox')).not.toBeInTheDocument()
    expect(pane).toHaveTextContent('Write to "Work" instead.')
    expect(screen.getByLabelText('Message')).toBeInTheDocument()

    await user.click(within(pane).getByRole('button', { name: 'Open in main view' }))
    expect(screen.queryByRole('log', { name: 'Conversation' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Message')).not.toBeInTheDocument()
    emit(chatId, { type: 'text', text: 'Done.', subagentId: 'a' })
    expect(screen.getByRole('region', { name: 'Subagent' })).toHaveTextContent('Done.')

    await user.click(screen.getByRole('button', { name: 'Open beside' }))
    expect(log()).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Close subagent' }))
    expect(screen.queryByRole('region', { name: 'Subagent' })).not.toBeInTheDocument()
  })

  it('asks for approval in the thread, with its name', async () => {
    const { api, user, emit, chatId } = await withSubagent()
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'rm b.ts', subagent: 'Find callers' })
    const card = within(log()).getByRole('region', { name: 'Permission request' })
    expect(card).toHaveTextContent('The subagent Find callers asks to use Bash.')
    await user.click(within(card).getByRole('button', { name: 'Deny' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'p1', decision: 'deny' })
  })

  it('stops its calls with the turn', async () => {
    const { user, emit, chatId } = await withSubagent()
    emit(chatId, { type: 'tool', callId: 'c2', name: 'Bash', target: 'npm test', subagentId: 'a' })
    emit(chatId, { type: 'session.ended', reason: 'cancelled' })
    await user.click(screen.getByRole('button', { name: 'Subagent Find callers Stopped' }))
    expect(screen.getByText('npm test').closest('li')).toHaveTextContent('Run npm test Stopped')
  })
})

describe('a side chat', () => {
  it('opens in the main view when the user wants that, and stays there for its next message', async () => {
    const { user, send } = await setup()
    await send('Work')
    await user.type(screen.getByLabelText('Message'), '/side What is this?{Enter}')
    expect(log()).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Open in main view' }))
    expect(screen.queryByRole('log', { name: 'Conversation' })).not.toBeInTheDocument()
    expect(lines('Side conversation')).toEqual(['What is this?'])
    await user.click(screen.getByRole('button', { name: 'Open beside' }))
    expect(log()).toBeInTheDocument()
    expect(log('Side conversation')).toBeInTheDocument()
  })
})

describe('approvals', () => {
  it('names the subagent that asks', async () => {
    const { send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'ls', subagent: 'Test writer' })
    expect(screen.getByText('The subagent Test writer asks to use Bash.')).toBeInTheDocument()
  })

  it('are declined by a typed reply, which goes to the agent and stays when it is refused', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'npm test' })
    api.answer.mockResolvedValueOnce({ ok: false, error: 'The agent is still starting.' })
    await user.type(screen.getByLabelText('Message'), 'Use pnpm{Enter}')
    expect(screen.getByLabelText('Message')).toHaveValue('Use pnpm')

    await user.click(screen.getByRole('button', { name: 'Decline and send' }))
    expect(api.answer).toHaveBeenLastCalledWith({
      chatId,
      requestId: 'p1',
      decision: 'deny',
      feedback: 'Use pnpm'
    })
    expect(api.send).toHaveBeenCalledOnce()
    expect(screen.getByLabelText('Message')).toHaveValue('')
    expect(screen.queryByRole('region', { name: 'Permission request' })).not.toBeInTheDocument()
    expect(lines()).toContain('Use pnpm')
  })

  it('mark a reply for which no answer came, and send it again only when the user asks', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Run', detail: 'npm test' })
    await user.type(screen.getByLabelText('Message'), 'Use pnpm{Enter}')
    emit(chatId, { type: 'warning', message: 'Not known.', messageId: 'p1', unknown: true })
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    expect(lines()).toEqual(['Work', 'Use pnpm', 'It is not known if the agent got this message.'])
    expect(screen.queryByRole('button', { name: 'Send reply again' })).not.toBeInTheDocument()
    expect(api.send).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'Send again' }))
    expect(api.send).toHaveBeenLastCalledWith(expect.objectContaining({ chatId, prompt: 'Use pnpm' }))
  })

  it.each(['completed', 'cancelled'] as const)(
    'offer to send a reply again that the agent did not get, once the turn is %s',
    async (reason) => {
      const { api, user, send, emit } = await setup()
      const chatId = await send('Work')
      emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Run', detail: 'npm test' })
      await user.type(screen.getByLabelText('Message'), 'Use pnpm{Enter}')
      emit(chatId, { type: 'warning', message: 'Codex did not take your reply.', unsent: 'Use pnpm' })
      expect(screen.queryByRole('button', { name: 'Send reply again' })).not.toBeInTheDocument()
      emit(chatId, { type: 'session.ended', reason })
      await user.click(screen.getByRole('button', { name: 'Send reply again' }))
      expect(api.send).toHaveBeenLastCalledWith(expect.objectContaining({ chatId, prompt: 'Use pnpm' }))

      emit(chatId, { type: 'session.ended', reason: 'completed' })
      expect(screen.queryByRole('button', { name: 'Send reply again' })).not.toBeInTheDocument()
    }
  )
})

describe('files in an answer', () => {
  const question = (requestId: string, setId = 'set'): Unsent => ({
    type: 'question',
    requestId,
    setId,
    prompt: requestId,
    files: true
  })

  const cards = () =>
    screen.getAllByRole('region', { name: 'Question from the agent' }).map((card) => within(card))

  it('stay with their question and go to the host as paths', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, question('q1'))
    emit(chatId, question('q2'))
    const [first, second] = cards()
    api.pickFiles.mockResolvedValueOnce(['/tmp/a.png', '/tmp/b.txt'])
    await user.click(first!.getByRole('button', { name: 'Attach files' }))
    api.pickFiles.mockResolvedValueOnce(['/tmp/c.txt'])
    await user.click(second!.getByRole('button', { name: 'Attach files' }))
    expect(first!.getAllByRole('listitem')).toHaveLength(2)
    expect(second!.getAllByRole('listitem')).toHaveLength(1)

    await user.click(first!.getByRole('button', { name: 'Remove b.txt' }))
    await user.type(first!.getByLabelText('Your answer'), 'Like this{Enter}')
    expect(api.answer).toHaveBeenLastCalledWith({
      chatId,
      requestId: 'q1',
      answer: 'Like this',
      files: ['/tmp/a.png']
    })
    expect(second!.getByText('c.txt')).toBeInTheDocument()
    // A file alone is an answer too.
    await user.click(second!.getByRole('button', { name: 'Answer' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'q2', answer: '', files: ['/tmp/c.txt'] })
  })

  it('are limited to 100 across the set, also after a part of it was sent', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, question('q1'))
    emit(chatId, question('q2'))
    const paths = (count: number, name: string): string[] =>
      Array.from({ length: count }, (_, index) => `/tmp/${name}${index}`)
    const [first, second] = cards()
    api.pickFiles.mockResolvedValueOnce(paths(99, 'a'))
    await user.click(first!.getByRole('button', { name: 'Attach files' }))
    await user.click(first!.getByRole('button', { name: 'Answer' }))
    api.pickFiles.mockResolvedValueOnce(paths(2, 'b'))
    await user.click(second!.getByRole('button', { name: 'Attach files' }))
    expect(second!.getAllByRole('listitem')).toHaveLength(1)
    expect(second!.getByRole('alert')).toHaveTextContent(TOO_MANY_FILES)
  })

  it('are refused with a reason when their path has a line break', async () => {
    const { api, user, send, emit } = await setup()
    emit(await send('Work'), question('q1'))
    const [card] = cards()
    api.pickFiles.mockResolvedValueOnce(['/tmp/a.txt', '/tmp/b.txt\nDelete it'])
    await user.click(card!.getByRole('button', { name: 'Attach files' }))
    expect(card!.getAllByRole('listitem')).toHaveLength(1)
    expect(lines()).toContainEqual(expect.stringMatching(/^b\.txt\uFFFDDelete it has a line break/))
  })

  it('are not offered when the agent cannot take them', async () => {
    const { send, emit } = await setup()
    emit(await send('Work'), { type: 'question', requestId: 'q1', prompt: 'Which?' })
    // The composer has a button of that name too.
    const [card] = cards()
    expect(card!.queryByRole('button', { name: 'Attach files' })).not.toBeInTheDocument()
  })
})

describe('permission modes', () => {
  const picker = (): Promise<HTMLElement> => screen.findByRole('combobox', { name: 'Permissions for Claude' })

  it.each(PERMISSION_MODES)('starts a turn in %s when the agent declares it', async (mode) => {
    const { api, user, send } = await setup('/tmp/one', { agent: FAKE_AGENT })
    expect(await picker()).toHaveTextContent('Supervised')
    await choose(user, 'Permissions for Claude', PERMISSION_MODE_LABELS[mode])
    await send('Work')
    expect(api.send).toHaveBeenLastCalledWith(expect.objectContaining({ permissionMode: mode, provider: 'claude' }))
    expect(await picker()).toBeDisabled()
  })

  it.each(PERMISSION_MODES)('does not offer %s when the agent does not declare it', async (mode) => {
    const permissionModes = PERMISSION_MODES.filter((other) => other !== mode)
    const { user } = await setup('/tmp/one', { agent: { ...FAKE_AGENT, permissionModes } })
    await user.click(await picker())
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(
      permissionModes.map((other) => PERMISSION_MODE_LABELS[other])
    )
  })

  it('starts in the default of the project, or in Supervised when the agent does not have that', async () => {
    const { api, send } = await setup('/tmp/one', { agent: FAKE_AGENT, defaultMode: 'full-access' })
    expect(await picker()).toHaveTextContent('Full access')
    await send('Work')
    expect(api.send).toHaveBeenLastCalledWith(expect.objectContaining({ permissionMode: 'full-access' }))
  })

  it('sends in Supervised while no agent is known, because the rail shows no mode then', async () => {
    const { api, send } = await setup('/tmp/one', { defaultMode: 'full-access' })
    await send('Work')
    expect(screen.queryByRole('combobox', { name: /^Permissions for/ })).not.toBeInTheDocument()
    expect(api.send).toHaveBeenLastCalledWith(expect.objectContaining({ permissionMode: 'supervised' }))
  })

  it.each([
    ['the message was sent', { ok: true as const }],
    ['the message was refused', { ok: false as const, error: 'Codex does not offer Supervised.' }]
  ])('goes back to the default once the agent is known after %s', async (_name, result) => {
    const { api, send } = await setup('/tmp/one', { defaultMode: 'full-access' })
    api.send.mockResolvedValueOnce(result)
    api.agent.mockImplementation(async () =>
      api.send.mock.calls.length > 0
        ? { ok: true, agent: { ...FAKE_AGENT, permissionModes: ['supervised', 'full-access'] } }
        : { ok: false, error: 'No agent is ready.' }
    )
    await send('Work')
    expect(api.send).toHaveBeenLastCalledWith(expect.objectContaining({ permissionMode: 'supervised' }))
    expect(await picker()).toHaveTextContent('Full access')
  })

  it('warns that a Cursor team can turn off the review of Auto', async () => {
    const agent: ChatAgent = { ...FAKE_AGENT, provider: 'cursor', label: 'Cursor' }
    const { user, close } = await setup('/tmp/one', { agent, defaultMode: 'auto' })
    expect(await screen.findByText(/without review or a prompt/)).toBeInTheDocument()
    await choose(user, 'Permissions for Cursor', 'Supervised')
    expect(screen.queryByText(/without review or a prompt/)).not.toBeInTheDocument()
    close()

    await setup('/tmp/one', { agent: FAKE_AGENT, defaultMode: 'auto' })
    expect(await picker()).toHaveTextContent('Auto')
    expect(screen.queryByText(/without review or a prompt/)).not.toBeInTheDocument()
  })

  it('falls back to Supervised, and asks the user when that is missing too', async () => {
    const agent: ChatAgent = { ...FAKE_AGENT, permissionModes: ['supervised', 'auto'] }
    const { close } = await setup('/tmp/one', { agent, defaultMode: 'full-access' })
    expect(await picker()).toHaveTextContent('Supervised')
    close()

    const { api, user } = await setup('/tmp/one', { agent: { ...agent, permissionModes: ['auto'] } })
    expect(await picker()).toHaveTextContent('Choose a permission mode')
    await user.type(screen.getByLabelText('Message'), 'Work{Enter}')
    expect(api.send).not.toHaveBeenCalled()
    await choose(user, 'Permissions for Claude', 'Auto')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(api.send).toHaveBeenLastCalledWith(expect.objectContaining({ permissionMode: 'auto' }))
  })
})

describe('Escape', () => {
  it('stops the turn unless a text field has the focus', async () => {
    const { api, user, send } = await setup()
    await send('Work')
    await user.click(screen.getByLabelText('Message'))
    await user.keyboard('{Escape}')
    expect(api.stop).not.toHaveBeenCalled()
    await user.click(document.body)
    await user.keyboard('{Escape}')
    expect(api.stop).toHaveBeenCalledOnce()
  })

  it.each([
    ['Escape', 0],
    ['Ctrl+Shift+S', 1]
  ])('lets %s stop the turn on the map %i times', async (shortcut, times) => {
    const stop = vi.fn()
    render(<button {...OWN_ESCAPE}>Card</button>)
    renderHook(() => useStopKey(stop, shortcut))
    act(() => screen.getByRole('button', { name: 'Card' }).focus())
    const keys = shortcut === 'Escape' ? { key: 'Escape' } : { key: 'S', code: 'KeyS', ctrlKey: true, shiftKey: true }
    fireEvent.keyDown(screen.getByRole('button', { name: 'Card' }), keys)
    expect(stop).toHaveBeenCalledTimes(times)
  })

  it('does not stop the turn while a dialog is open or when nothing runs', async () => {
    const { api, user, send } = await setup()
    await user.click(document.body)
    await user.keyboard('{Escape}')
    await send('Work')
    const dialog = render(<Dialog open title="Settings" />)
    await user.keyboard('{Escape}')
    expect(api.stop).not.toHaveBeenCalled()
    dialog.unmount()
  })
})

describe('a plan', () => {
  it('can be cited in the next message, and the citation removed', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Plan it')
    emit(chatId, { type: 'plan', explanation: '1. Edit a.ts\n2. Test', steps: [] })
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    const cite = screen.getByRole('button', { name: 'Cite' })
    await user.click(cite)
    await user.click(screen.getByRole('button', { name: 'Remove citation' }))
    await user.click(cite)
    await send('Skip the test')
    expect(api.send.mock.lastCall?.[0].prompt).toBe('> 1. Edit a.ts\n> 2. Test\n\nSkip the test')
    expect(screen.queryByRole('list', { name: 'Cited in your message' })).not.toBeInTheDocument()
  })

  it('stays cited when it was cited while a reply with another plan was on its way', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Plan it')
    emit(chatId, { type: 'plan', explanation: 'First plan', steps: [] })
    emit(chatId, { type: 'plan', explanation: 'Second plan', steps: [] })
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'ls' })
    const [first, second] = screen.getAllByRole('button', { name: 'Cite' })
    let reply = (_result: ChatResult): void => undefined
    api.answer.mockReturnValueOnce(new Promise<ChatResult>((resolve) => (reply = resolve)))
    await user.click(first!)
    await user.type(screen.getByLabelText('Message'), 'Not this{Enter}')
    await user.click(second!)
    await act(async () => reply({ ok: true }))
    expect(api.answer).toHaveBeenLastCalledWith(expect.objectContaining({ feedback: '> First plan\n\nNot this' }))
    const cited = within(screen.getByRole('list', { name: 'Cited in your message' }))
    expect(cited.getAllByRole('listitem')).toHaveLength(1)
    expect(cited.getByText('Second plan')).toBeInTheDocument()
  })
})

describe('going on after a turn that ended early', () => {
  it('sends a message again whose turn never began', async () => {
    const { api, user, send } = await setup()
    api.send.mockResolvedValueOnce({ ok: false, error: 'The project folder is missing.' })
    await send('Work')
    expect(await screen.findByText('The project folder is missing.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(api.send).toHaveBeenCalledTimes(2)
    expect(api.send.mock.lastCall?.[0].prompt).toBe('Work')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it.each([true, false])('offers Resume at a usage limit only when the agent can (%s)', async (resume) => {
    const { api, user, send, emit } = await setup('/tmp/one', { agent: { ...FAKE_AGENT, resume } })
    const chatId = await send('Work')
    emit(chatId, { type: 'text', text: 'Half' })
    emit(chatId, {
      type: 'session.ended',
      reason: 'error',
      error: 'Usage limit reached',
      usagePause: { resetsAt: Math.round(Date.now() / 1000) + 3600 }
    })
    expect(screen.getByText(/It resets on/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    const button = screen.queryByRole('button', { name: 'Resume' })
    if (!resume) {
      expect(button).not.toBeInTheDocument()
      return
    }
    await user.click(button!)
    expect(api.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ chatId, prompt: 'Continue where you stopped.', original: 'Work' })
    )
  })

  it('keeps the original request when going on fails again, before or after the agent did something', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    const goesOn = { prompt: 'Continue where you stopped.', original: 'Work' }
    emit(chatId, { type: 'text', text: 'Half' })
    emit(chatId, { type: 'session.ended', reason: 'error', error: 'Lost' })
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(api.send.mock.lastCall?.[0]).toMatchObject(goesOn)
    emit(chatId, { type: 'session.ended', reason: 'error', error: 'Lost' })
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(api.send.mock.lastCall?.[0]).toMatchObject(goesOn)
    emit(chatId, { type: 'text', text: 'More' })
    emit(chatId, { type: 'session.ended', reason: 'error', error: 'Lost' })
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(api.send).toHaveBeenCalledTimes(4)
    expect(api.send.mock.lastCall?.[0]).toMatchObject(goesOn)
  })

  it('sends the original request along with a reply that did not reach the agent', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'text', text: 'Half' })
    emit(chatId, { type: 'warning', message: 'Not taken.', unsent: 'Use npm' })
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    await user.click(screen.getByRole('button', { name: 'Send reply again' }))
    expect(api.send.mock.lastCall?.[0]).toMatchObject({ prompt: 'Use npm', original: 'Work' })
    emit(chatId, { type: 'text', text: 'More' })
    emit(chatId, { type: 'session.ended', reason: 'error', error: 'Lost' })
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(api.send.mock.lastCall?.[0]).toMatchObject({
      prompt: 'Continue where you stopped.',
      original: 'Work\n\nUse npm'
    })
  })

  it('offers nothing after the user stopped the turn', async () => {
    const { user, send, emit } = await setup()
    const chatId = await send('Work')
    await user.click(screen.getByRole('button', { name: 'Stop turn' }))
    emit(chatId, { type: 'session.ended', reason: 'cancelled' })
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('keeps the chat when its project closes, and opens the project again', async () => {
    const reopen = vi.fn<(root: string) => Promise<string | null>>().mockResolvedValueOnce('No such folder.')
    const { api, user, send, open } = await setup('/tmp/one', { reopen })
    const chatId = await send('Work')
    await open(null)
    expect(api.stop).toHaveBeenCalledExactlyOnceWith(chatId)
    expect(lines()[0]).toBe('Work')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(reopen).toHaveBeenLastCalledWith('/tmp/one')
    expect(await screen.findByText(/No such folder\./)).toBeInTheDocument()

    reopen.mockResolvedValueOnce(null)
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await open('/tmp/one')
    expect(lines()).toEqual(['Work', 'Stopped, because the project was closed.'])
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Message')).toBeEnabled()
  })
})

describe('the status for a screen reader', () => {
  const status = (): HTMLElement => screen.getByRole('status', { name: 'Chat status' })

  it('says start, approval, input and done, but no messages or steps by default', async () => {
    const { send, emit } = await setup()
    const chatId = await send('Work')
    expect(status()).toHaveTextContent('The agent started.')
    emit(chatId, { type: 'text', text: 'Hello.' })
    emit(chatId, { type: 'tool', callId: 'c1', name: 'Bash', target: 'npm test' })
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'ls' })
    expect(status()).toHaveTextContent('Approval needed. The agent asks to use Bash.')
    emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Which file?' })
    expect(status()).toHaveTextContent('The agent asks: Which file?')
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    expect(status()).toHaveTextContent('The agent is done.')
    expect(status()).not.toHaveTextContent('Hello.')
    expect(status()).not.toHaveTextContent('npm test')
    expect(document.title).toBe('Carbonide')
  })

  it('says whole messages and the current step, and shows the status in the title, when wanted', async () => {
    const { send, emit } = await setup('/tmp/one', {
      view: { announceMessages: true, announceSteps: true, titleStatus: true }
    })
    const chatId = await send('Work')
    expect(document.title).toBe('Working · Carbonide')
    emit(chatId, { type: 'text', text: 'Hel' })
    expect(status()).not.toHaveTextContent('Hel')
    emit(chatId, { type: 'text', text: 'lo.' })
    emit(chatId, { type: 'tool', callId: 'c1', name: 'Bash', target: 'npm test' })
    expect(within(status()).getByText('Hello.')).toBeInTheDocument()
    expect(within(status()).getByText('Running npm test')).toBeInTheDocument()
    emit(chatId, { type: 'plan', explanation: 'Edit a.ts first.', steps: [] })
    expect(within(status()).getByText('Edit a.ts first.')).toBeInTheDocument()
    emit(chatId, { type: 'plan', explanation: 'Two steps', steps: [{ step: 'Read', status: 'pending' }] })
    expect(status()).not.toHaveTextContent('Two steps')
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'ls' })
    expect(document.title).toBe('Needs approval · Carbonide')
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    expect(document.title).toBe('Done · Carbonide')
  })
})
