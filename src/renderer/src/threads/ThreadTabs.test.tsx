/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { lines, memoryStore, setupRail } from './rail.fixture'

type Rail = Awaited<ReturnType<typeof setupRail>>

const strip = () => within(screen.getByRole('tablist', { name: 'Open threads' }))
const names = () => strip().getAllByRole('tab').map((tab) => tab.textContent)
const tab = (name: string) => strip().getByRole('tab', { name })
const list = () => within(screen.getByRole('navigation', { name: 'Threads' }))
const button = (name: string) => screen.getByRole('button', { name })

/** Starts a thread in a tab of its own and leaves its turn running. */
async function started(rail: Rail, text: string): Promise<string> {
  await rail.user.click(button('New thread tab'))
  return rail.send(text)
}

async function finished(rail: Rail, text: string): Promise<string> {
  const id = await started(rail, text)
  rail.emit(id, { type: 'session.ended', reason: 'completed' })
  return id
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the thread tabs', () => {
  it('open with a new thread and from the list, and come back after a restart', async () => {
    const store = memoryStore()
    const rail = await setupRail('/tmp/one', store)
    expect(names()).toEqual(['New thread'])
    // Closing the only tab would only open another one like it.
    expect(screen.queryByRole('button', { name: 'Close New thread' })).not.toBeInTheDocument()
    for (const title of ['Alpha', 'Beta', 'Gamma']) {
      await finished(rail, title)
    }
    expect(names()).toEqual(['Alpha', 'Beta', 'Gamma'])
    expect(tab('Gamma')).toHaveAttribute('aria-selected', 'true')

    await rail.user.click(tab('Alpha'))
    expect(lines()).toEqual(['Alpha'])
    await rail.user.click(button('Close Beta'))
    expect(names()).toEqual(['Alpha', 'Gamma'])
    rail.close()

    const again = await setupRail('/tmp/one', memoryStore(store.saved))
    expect(names()).toEqual(['Alpha', 'Gamma'])
    expect(tab('Alpha')).toHaveAttribute('aria-selected', 'true')
    await again.user.click(list().getByRole('button', { name: /^Beta/ }))
    expect(names()).toEqual(['Alpha', 'Gamma', 'Beta'])
    expect(lines()).toEqual(['Beta'])
  })

  it('are linked to the conversation while it is on screen', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    await finished(rail, 'Beta')
    for (const name of ['Alpha', 'Beta']) {
      await rail.user.click(tab(name))
      const pane = screen.getByRole('tabpanel', { name })
      expect(within(pane).getByRole('log', { name: 'Conversation' })).toHaveTextContent(name)
      expect(tab(name)).toHaveAttribute('aria-controls', pane.id)
    }
    expect(tab('Alpha')).not.toHaveAttribute('aria-controls')

    await rail.user.type(screen.getByLabelText('Message'), '/side Why?{Enter}')
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1)
    await rail.user.click(button('Open in main view'))
    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument()
    expect(strip().getByRole('tab', { name: /^Beta/ })).not.toHaveAttribute('aria-controls')
  })

  it('say with a dot and in the name which thread works and which one needs the user', async () => {
    const rail = await setupRail()
    const first = await started(rail, 'Alpha')
    const second = await started(rail, 'Beta')
    await finished(rail, 'Gamma')
    rail.emit(second, { type: 'permission', requestId: 'p', tool: 'Bash', detail: 'npm test' })
    expect(names()).toEqual(['Alpha, working', 'Beta, needs you', 'Gamma'])
    expect(tab('Alpha, working').querySelector('.thread-dot--working')).toBeInTheDocument()
    expect(tab('Beta, needs you').querySelector('.thread-dot--needs-you')).toBeInTheDocument()
    expect(tab('Gamma').querySelector('.thread-dot')).not.toBeInTheDocument()

    rail.emit(first, { type: 'question', requestId: 'q', prompt: 'Which file?' })
    rail.emit(second, { type: 'session.ended', reason: 'completed' })
    expect(names()).toEqual(['Alpha, needs you', 'Beta', 'Gamma'])
  })

  it('show on the tab of the parent that a child thread works or needs the user', async () => {
    const rail = await setupRail()
    const parent = await started(rail, 'Build it')
    rail.publish({
      chatId: parent,
      event: {
        type: 'chat.delegated',
        child: { chatId: 'child', title: 'Tests', prompt: 'Test it', permissionMode: 'supervised', provider: 'codex' }
      }
    })
    rail.emit(parent, { type: 'session.ended', reason: 'completed' })
    expect(names()).toEqual(['Build it, working'])
    rail.emit('child', { type: 'permission', requestId: 'p', tool: 'Bash', detail: 'npm test' })
    expect(names()).toEqual(['Build it, needs you'])
  })

  it('close without ending the work of the thread, which stays in the list', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    const id = await started(rail, 'Beta')
    await rail.user.click(button('Close Beta'))
    expect(names()).toEqual(['Alpha'])
    expect(lines()).toEqual(['Alpha'])
    expect(rail.api.stop).not.toHaveBeenCalled()

    rail.emit(id, { type: 'text', text: 'Still here.' })
    rail.emit(id, { type: 'session.ended', reason: 'completed' })
    await rail.user.click(list().getByRole('button', { name: /^Beta/ }))
    expect(names()).toEqual(['Alpha', 'Beta'])
    expect(lines()).toEqual(['Beta', 'Still here.'])
  })

  it('show the next tab when the open one closes, and an empty thread after the last one', async () => {
    const rail = await setupRail()
    for (const title of ['Alpha', 'Beta', 'Gamma']) {
      await finished(rail, title)
    }
    await rail.user.click(tab('Beta'))
    await rail.user.keyboard('{Delete}')
    expect(tab('Gamma')).toHaveAttribute('aria-selected', 'true')
    expect(tab('Gamma')).toHaveFocus()
    await rail.user.keyboard('{Delete}')
    expect(tab('Alpha')).toHaveAttribute('aria-selected', 'true')
    await rail.user.keyboard('{Delete}')
    expect(names()).toEqual(['New thread'])
    expect(list().getByRole('button', { name: /^Alpha/ })).toBeInTheDocument()
  })

  it('scroll when there are many, and always keep the open one in view', async () => {
    const styles = join(dirname(fileURLToPath(import.meta.url)), '../styles.css')
    const style = document.createElement('style')
    style.textContent = readFileSync(styles, 'utf8').replace(/@import[^;]*;/, '')
    // This browser has no layout, so it does not know this function.
    const reveal = vi.fn()
    Element.prototype.scrollIntoView = reveal
    try {
      const rail = await setupRail()
      const titles = Array.from({ length: 12 }, (_, at) => `Task ${at + 1}`)
      for (const title of titles) {
        await finished(rail, title)
      }
      expect(names()).toEqual(titles)
      // Added only now, because every render and click is much slower with the whole stylesheet.
      document.head.append(style)
      expect(getComputedStyle(screen.getByRole('tablist', { name: 'Open threads' })).overflowX).toBe('auto')

      await rail.user.click(tab('Task 1'))
      const box = tab('Task 1').parentElement!
      expect(getComputedStyle(box).position).toBe('sticky')
      expect(getComputedStyle(tab('Task 2').parentElement!).position).not.toBe('sticky')
      expect(reveal.mock.contexts.at(-1)).toBe(tab('Task 1'))
    } finally {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
      style.remove()
    }
  })

  it('open an earlier thread from the history, also an archived one', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    await finished(rail, 'Beta')
    await rail.user.click(button('Thread history'))
    const history = () => within(screen.getByRole('group', { name: 'Earlier threads' }))
    expect(history().getByText('Every thread has a tab.')).toBeInTheDocument()
    await rail.user.keyboard('{Escape}')
    expect(screen.queryByRole('group', { name: 'Earlier threads' })).not.toBeInTheDocument()
    expect(button('Thread history')).toHaveFocus()

    await rail.user.click(list().getByRole('button', { name: 'Actions for Alpha' }))
    await rail.user.click(list().getByRole('button', { name: 'Archive' }))
    await rail.user.click(button('Close Alpha'))
    await rail.user.click(button('Thread history'))
    await rail.user.click(history().getByRole('button', { name: /^Alpha.*archived$/ }))
    expect(names()).toEqual(['Beta', 'Alpha'])
    expect(lines()).toEqual(['Alpha'])
    expect(screen.queryByRole('group', { name: 'Earlier threads' })).not.toBeInTheDocument()
  })

  it('keep the tools of the thread closed until the user asks for them', async () => {
    const rail = await setupRail('/tmp/one', memoryStore(), { tools: false })
    await finished(rail, 'Alpha')
    expect(screen.queryByRole('button', { name: 'Previous turn' })).not.toBeInTheDocument()
    await rail.user.keyboard('{Control>}f{/Control}')
    expect(screen.getByRole('searchbox', { name: 'Find in chat' })).toHaveFocus()
    expect(screen.queryByRole('combobox', { name: 'Tool calls' })).not.toBeInTheDocument()
    await rail.user.keyboard('{Escape}')
    expect(screen.queryByRole('searchbox', { name: 'Find in chat' })).not.toBeInTheDocument()

    await rail.user.click(button('Thread tools'))
    expect(button('Previous turn')).toBeInTheDocument()
    expect(button('Copy thread reference')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Tool calls' })).toBeInTheDocument()
  })

  it('keep the tools in reach when the project closes and the thread can only be read', async () => {
    const rail = await setupRail('/tmp/one', memoryStore(), { tools: false })
    await finished(rail, 'Alpha')
    await rail.open(null)
    expect(names()).toEqual(['Alpha'])
    expect(screen.queryByRole('button', { name: 'New thread tab' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Thread history' })).not.toBeInTheDocument()

    await rail.user.click(button('Thread tools'))
    expect(button('Previous turn')).toBeInTheDocument()
    expect(button('Usage')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Tool calls' })).toBeInTheDocument()
    await rail.user.click(button('Thread tools'))
    expect(screen.queryByRole('button', { name: 'Usage' })).not.toBeInTheDocument()
  })
})
