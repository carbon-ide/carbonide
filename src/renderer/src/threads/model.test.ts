import { describe, expect, it } from 'vitest'
import type { Thread, ThreadItem } from '../../../shared/threads'
import {
  SETTLE_AFTER_MS,
  historyOf,
  linkedThread,
  matchThread,
  newThread,
  sideCommand,
  snoozePresets,
  sweepThread,
  takeReferences,
  threadReference,
  titleFrom,
  withMessageIds
} from './model'

const NOW = new Date(2026, 0, 7, 15).getTime() // A Wednesday.

describe('titles', () => {
  it.each([
    ['fix the login page', 'Fix the login page'],
    ['\n## Plan\nmore text', 'Plan'],
    ['```\n**Build** `x`', 'Build x'],
    ['***', 'New thread']
  ])('makes a title of %j', (prompt, title) => {
    expect(titleFrom(prompt)).toBe(title)
  })

  it('cuts a long line between two words', () => {
    const title = titleFrom('word '.repeat(40))
    expect(title.length).toBeLessThanOrEqual(61)
    expect(title).toMatch(/ word…$/)
  })
})

describe('search', () => {
  const thread = newThread({
    now: NOW,
    title: 'Login page',
    branch: 'feat/sign-in',
    items: [
      { kind: 'user', text: 'Fix it' },
      { kind: 'agent', text: 'The cookie was missing.' }
    ]
  })

  it('looks at the title, the branch and the messages', () => {
    expect(matchThread(thread, 'LOGIN')).toEqual({ excerpt: null })
    expect(matchThread(thread, 'sign-in')).toEqual({ excerpt: 'Branch feat/sign-in' })
    expect(matchThread(thread, 'cookie')).toEqual({ excerpt: 'The cookie was missing.' })
    expect(matchThread(thread, 'database')).toBeNull()
  })
})

describe('the history of a thread', () => {
  it('keeps a message with unknown delivery only when it joined a running turn', () => {
    const items: ThreadItem[] = [
      { kind: 'user', text: 'Build it' },
      { kind: 'user', text: 'Use tabs', messageId: 'steered', delivery: 'unknown' },
      { kind: 'agent', text: 'Switched to tabs' },
      { kind: 'user', text: 'Not npm', messageId: 'answer', asked: true, delivery: 'unknown' },
      { kind: 'user', text: 'Add tests', messageId: 'first', delivery: 'resent' },
      { kind: 'user', text: 'Add tests', messageId: 'second' },
      { kind: 'user', text: 'Delete it', delivery: 'unknown' }
    ]
    expect(historyOf(newThread({ now: NOW, items })).map(({ text }) => text)).toEqual([
      'Build it',
      'Use tabs',
      'Switched to tabs',
      'Not npm',
      'Add tests'
    ])
  })
})

describe('a reference to another thread', () => {
  it.each(['unknown', 'resent'] as const)('does not bring back a message of the reader that is marked %s', (delivery) => {
    const sent = { kind: 'user', text: 'Delete the old tests', id: 'sent' } as const
    const reader = newThread({ now: NOW, items: [{ ...sent, delivery }] })
    // The side chat was opened before the message was marked.
    const side = {
      ...newThread({ now: NOW, items: [{ kind: 'user', text: 'Side' }] }),
      parentId: reader.id,
      context: historyOf({ ...reader, items: [sent] })
    }
    expect(linkedThread(side, reader).slice(1).map(({ text }) => text)).toEqual(['The user wrote in that thread:\nSide'])
  })

  it('leaves out what the reader has, also in threads that were saved without message ids', () => {
    const items: ThreadItem[] = [
      { kind: 'user', text: 'Main' },
      { kind: 'note', text: 'A note' },
      { kind: 'agent', text: 'Same words' }
    ]
    const main = withMessageIds(newThread({ now: NOW, items }))
    expect(withMessageIds(main)).toBe(main)
    const own: ThreadItem = { kind: 'agent', text: 'Same words', id: 'own' }
    const fork = newThread({ now: NOW, items: [...main.items, own] })
    const said = (reader: Thread | null) => linkedThread(fork, reader).slice(1).map(({ text }) => text.split('\n').at(-1))
    expect(said(null)).toEqual(['Main', 'Same words', 'Same words'])
    expect(said(main)).toEqual(['Same words'])
    // The names stay the same when the file is read again.
    expect(said(withMessageIds({ ...main, items }))).toEqual(['Same words'])
  })

  it('leaves out a context that was saved without message ids, but only for a reader', () => {
    const main = withMessageIds(newThread({ now: NOW, items: [{ kind: 'user', text: 'Main' }] }))
    const side = withMessageIds({
      ...newThread({ now: NOW, items: [{ kind: 'user', text: 'Side' }] }),
      parentId: main.id,
      context: [
        { from: 'user', text: 'Main' },
        { from: 'agent', text: 'Added in between', id: 'between' }
      ]
    })
    const said = (reader: Thread | null) => linkedThread(side, reader).slice(1).map(({ text }) => text.split('\n').at(-1))
    expect(said(main)).toEqual(['Added in between', 'Side'])
    expect(said(null)).toEqual(['Main', 'Added in between', 'Side'])
  })

  it('keeps the context of a side chat of a child thread that was saved without message ids', () => {
    const main = withMessageIds(newThread({ now: NOW, items: [{ kind: 'user', text: 'Main' }] }))
    // The parent of such a side chat is the main thread, but its context is the conversation of the child thread.
    const side = withMessageIds({
      ...newThread({ now: NOW, items: [{ kind: 'user', text: 'Side' }] }),
      parentId: main.id,
      context: [
        { from: 'user', text: 'Main' },
        { from: 'agent', text: 'Main' },
        { from: 'user', text: 'Child task' },
        { from: 'agent', text: 'Child answer' }
      ]
    })
    expect(linkedThread(side, main).slice(1).map(({ text }) => text)).toEqual([
      'The agent wrote in that thread:\nMain',
      'The user wrote in that thread:\nChild task',
      'The agent wrote in that thread:\nChild answer',
      'The user wrote in that thread:\nSide'
    ])
  })
})

describe('time', () => {
  const used = newThread({ now: NOW, items: [{ kind: 'user', text: 'Hi' }] })

  it('settles a thread after a week without use, unless something keeps it', () => {
    const later = NOW + SETTLE_AFTER_MS
    expect(sweepThread(used, false, later - 1)).toBe(used)
    expect(sweepThread(used, false, later).settledAt).toBe(later)
    expect(sweepThread(used, true, later).settledAt).toBeNull()
    for (const kept of [{ neverSettle: true }, { pinned: 0 }, { parentId: 'parent' }]) {
      expect(sweepThread({ ...used, ...kept }, false, later).settledAt).toBeNull()
    }
  })

  it('wakes a snoozed thread when its time comes', () => {
    const snoozed = { ...used, snoozedUntil: NOW + 10 }
    expect(sweepThread(snoozed, false, NOW)).toBe(snoozed)
    expect(sweepThread(snoozed, false, NOW + 10)).toMatchObject({ snoozedUntil: null, activeAt: NOW + 10 })
  })

  it('offers snooze times that are all in the future', () => {
    expect(snoozePresets(NOW).map(({ until }) => until)).toEqual([
      NOW + 3_600_000,
      NOW + 3 * 3_600_000,
      new Date(2026, 0, 8, 9).getTime(),
      new Date(2026, 0, 12, 9).getTime()
    ])
    const monday = new Date(2026, 0, 12, 8).getTime()
    expect(snoozePresets(monday).at(-1)?.until).toBe(new Date(2026, 0, 19, 9).getTime())
  })
})

describe('composer text', () => {
  it('knows the side chat commands', () => {
    expect(sideCommand('/side why?')).toBe('why?')
    expect(sideCommand('/btw')).toBe('')
    expect(sideCommand('/sideways')).toBeNull()
    expect(sideCommand('go /side')).toBeNull()
  })

  it('takes references to known threads out of a text', () => {
    const thread = newThread({ now: NOW, title: 'Fix [login]' })
    const find = (id: string) => (id === thread.id ? thread : undefined)
    const reference = threadReference(thread)
    expect(takeReferences(`See ${reference}`, find)).toEqual({
      text: 'See',
      threads: [{ id: thread.id, title: 'Fix [login]' }]
    })
    expect(takeReferences(`${reference} ${reference}`, find).threads).toHaveLength(1)
    const unknown =' [x](carbonide://thread/nobody) '
    expect(takeReferences(unknown, find)).toEqual({ text: unknown, threads: [] })
  })

  it.each([
    ['REF\n    a = 1\n    b = 2\n', '    a = 1\n    b = 2'],
    ['REF \r\n \r\n  - a\r\n  - b', '  - a\r\n  - b'],
    ['REF  this', 'this'],
    ['REF REF this', 'this'],
    ['See REF this', 'See this'],
    ['- a\n  REF b', '- a\n  b'],
    [' REF \n ', '']
  ])('keeps the indentation of the text around a reference in %j', (pasted, text) => {
    const thread = newThread({ now: NOW, title: 'Alpha' })
    expect(takeReferences(pasted.replaceAll('REF', threadReference(thread)), () => thread).text).toBe(text)
  })
})
