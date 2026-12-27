import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CARBONIDE_DARK, CARBONIDE_LIGHT } from '../../shared/themes'
import { FRAME_URL } from '../../shared/visual'
import { framePage, readTheme, SandboxFrame } from './SandboxFrame'
import { applyTheme } from './theme'
import { log, setupRail } from './threads/rail.fixture'

const HTML = '<p>Up by 4%</p><script>parent.carbonide.chat.send({})</script>'

afterEach(() => {
  delete document.documentElement.dataset.theme
  document.documentElement.removeAttribute('style')
})

/** What the window sends to the page, and a way to send as the page. */
function connect(frame: HTMLIFrameElement) {
  const page = frame.contentWindow as Window
  const post = vi.spyOn(page, 'postMessage').mockImplementation(() => undefined)
  const say = (data: unknown, source: Window = page): void =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data, source }))
    })
  return { post, say }
}

const frameOf = (title: string): HTMLIFrameElement => screen.getByTitle<HTMLIFrameElement>(title)

describe('a visual reply', () => {
  it('is in a sandbox that cannot read the session of the app', async () => {
    const { api, send, emit } = await setupRail()
    const chatId = await send('Show me')
    emit(chatId, { type: 'visual', title: 'Sales', html: HTML, text: 'Sales\nUp by 4%' })
    const frame = frameOf('Sales')
    // With only this token, the page has an origin of its own, so the window, its storage, and its API are out of reach.
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    expect(frame.getAttribute('src')).toBe(FRAME_URL)
    expect(frame.hasAttribute('srcdoc')).toBe(false)
    // The HTML is never a part of the document of the app.
    expect(log().innerHTML).not.toContain('parent.carbonide')

    const { post, say } = connect(frame)
    api.send.mockClear()
    // A visual has no messages that do anything.
    say({ type: 'chat.send', prompt: 'Delete everything' })
    say({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write' } })
    say('text')
    say(null)
    expect(post).not.toHaveBeenCalled()
    expect(api.send).not.toHaveBeenCalled()
    expect(api.answer).not.toHaveBeenCalled()

    say({ type: 'carbonide.ready' })
    expect(post).toHaveBeenCalledExactlyOnceWith(
      { type: 'carbonide.show', html: framePage(HTML, readTheme()) },
      '*'
    )
  })

  it('is found by its saved text, which opens below it', async () => {
    const { user, send, emit } = await setupRail()
    const chatId = await send('Show me')
    emit(chatId, { type: 'visual', title: 'Sales', html: HTML, text: 'Sales\nUp by 4%' })
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    const text = () => log().querySelector('.chat-visual [data-item]')
    expect(text()).toBeNull()
    await user.type(screen.getByLabelText('Find in chat'), 'by 4%')
    expect(screen.getByText('1 of 1')).toBeInTheDocument()
    expect(text()).toHaveTextContent('Up by 4%')
    expect(text()).toHaveAttribute('data-found', 'true')
  })

  it('stays after a restart', async () => {
    const { store, send, emit, close } = await setupRail()
    const chatId = await send('Show me')
    emit(chatId, { type: 'visual', title: 'Sales', html: HTML, text: 'Sales' })
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    close()
    await setupRail('/tmp/one', store)
    expect(frameOf('Sales')).toBeInTheDocument()
  })

  it('says so in its frame when its page could not be read', async () => {
    const { store, send, emit, close } = await setupRail()
    const chatId = await send('Show me')
    emit(chatId, { type: 'visual', title: 'Sales', html: 'x'.repeat(50_000), text: 'Sales' })
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    close()
    delete store.saved['/tmp/one']?.pages
    await setupRail('/tmp/one', store)
    const { post, say } = connect(frameOf('Sales'))
    say({ type: 'carbonide.ready' })
    expect(post).toHaveBeenCalledExactlyOnceWith(
      { type: 'carbonide.show', html: expect.stringContaining('This page could not be read.') },
      '*'
    )
  })
})

describe('SandboxFrame', () => {
  it('listens only to its own page, and limits how high it gets', () => {
    const onMessage = vi.fn()
    render(<SandboxFrame title="App" html="x" onMessage={onMessage} />)
    const frame = frameOf('App')
    const { post, say } = connect(frame)
    say({ type: 'carbonide.ready' }, window)
    say({ type: 'other' }, window)
    expect(post).not.toHaveBeenCalled()
    expect(onMessage).not.toHaveBeenCalled()

    say({ type: 'carbonide.size', height: 300 })
    expect(frame.style.height).toBe('300px')
    say({ type: 'carbonide.size', height: 1e9 })
    expect(frame.style.height).toBe('720px')
    say({ type: 'carbonide.size', height: '5px;position:fixed' })
    expect(frame.style.height).toBe('720px')

    say({ type: 'other' })
    expect(onMessage).toHaveBeenCalledExactlyOnceWith({ type: 'other' }, expect.any(Function))
  })

  const rows = (every: number) => (_frame: number, time: number) => Math.min(100 + 30 * Math.floor(time / every), 490)
  /** Each entry is a time, and how much the page grows then. */
  const steps =
    (...growth: Array<[number, number]>) =>
    (_frame: number, time: number) =>
      growth.reduce((height, [at, more]) => (time >= at ? height + more : height), 100)
  it.each<[string, (frame: number, time: number) => number, number]>([
    ['ends at the limit for a page that is always higher than its frame', (frame) => frame + 24, 720],
    ['ends at the limit for a page that is a multiple of its frame', (frame) => frame * 1.2, 720],
    ['fits a page that gets smaller', (_frame, time) => (time < 480 ? 500 : 200), 200],
    ['fits a page that adds rows at uneven times', steps([48, 30], [96, 30], [144, 30], [480, 30]), 220],
    ['fits a page that adds rows of uneven heights', steps([48, 30], [96, 30], [144, 30], [480, 400]), 590],
    ['fits a page that is partly as high as its frame', (frame) => 200 + frame / 2, 400],
    ['fits a page with a height of its own', () => 500, 500],
    ['fits a page that adds equal rows slowly', rows(480), 490],
    ['fits a page that adds equal rows while its frame grows', rows(48), 490],
    ['fits a page that adds an equal row each time it is drawn', rows(16), 490]
  ])('%s', (_what, heightIn, expected) => {
    // Runs the script of the page in a frame that takes each height that the script asks for.
    const [, script = ''] = /<script>([\s\S]*?)<\/script>/.exec(framePage('', readTheme())) ?? []
    render(<SandboxFrame title="App" html="x" />)
    const frame = frameOf('App')
    const { say } = connect(frame)
    const shown = (): number => parseFloat(frame.style.height)
    let observe: () => void = () => undefined
    let time = 0
    const root = { getBoundingClientRect: () => ({ height: heightIn(shown(), time) }) }
    class Observer {
      constructor(callback: () => void) {
        observe = callback
      }
      observe(): void {}
    }
    const run = new Function('addEventListener', 'parent', 'document', 'ResizeObserver', script)
    run(() => undefined, { postMessage: (data: unknown) => say(data) }, { documentElement: root }, Observer)
    for (; time < 10_000; time += 16) {
      observe()
    }
    expect(Math.abs(shown() - expected)).toBeLessThanOrEqual(2)
  })

  it('follows the theme of the app', async () => {
    applyTheme(CARBONIDE_DARK)
    render(<SandboxFrame title="App" html="x" />)
    const { post } = connect(frameOf('App'))
    expect(framePage('x', readTheme())).toContain('color-scheme: dark')
    applyTheme(CARBONIDE_LIGHT)
    await waitFor(() =>
      expect(post).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: 'carbonide.theme', dark: false }),
        '*'
      )
    )
    expect(framePage('x', readTheme())).toContain('color-scheme: light')
  })

  it('gets the new colors when one dark theme replaces another', async () => {
    applyTheme(CARBONIDE_DARK)
    render(<SandboxFrame title="App" html="x" />)
    const { post } = connect(frameOf('App'))
    const colors = { ...CARBONIDE_DARK.colors, 'panel.background': '#123456' }
    applyTheme({ ...CARBONIDE_DARK, colors })
    await waitFor(() =>
      expect(post).toHaveBeenCalledExactlyOnceWith(
        {
          type: 'carbonide.theme',
          dark: true,
          tokens: expect.objectContaining({
            '--color-panel-background': '#123456',
            '--color-text': CARBONIDE_DARK.colors.text
          })
        },
        '*'
      )
    )
  })
})
