import { describe, expect, it, vi } from 'vitest'
import type { TitlePreferences } from '../shared/threads'
import { requestThreadTitle } from './thread-title'

const LOCAL: TitlePreferences = {
  instructions: 'Use Dutch.',
  endpoint: 'http://localhost:11434/v1/',
  model: 'small',
  keyVariable: ''
}

function answer(content: unknown, status = 200) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status }))
}

describe('requestThreadTitle', () => {
  it('asks a local model without a key, and passes the title instructions on', async () => {
    const fetch = answer('"Pagina hernoemen"\nMore text')
    await expect(requestThreadTitle(LOCAL, 'Rename the page', { fetch, env: {} })).resolves.toEqual({
      ok: true,
      title: 'Pagina hernoemen'
    })
    const [url, init] = fetch.mock.calls[0] ?? []
    expect(url).toBe('http://localhost:11434/v1/chat/completions')
    expect(init).toMatchObject({ redirect: 'error', headers: { 'content-type': 'application/json' } })
    expect(init?.headers).not.toHaveProperty('authorization')
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    expect(body.model).toBe('small')
    expect(body.messages[0]?.content).toContain('Use Dutch.')
    expect(body.messages[1]?.content).toBe('Rename the page')
  })

  it("sends only the user's own key, and only over https", async () => {
    const fetch = answer('Rename page')
    const remote = { ...LOCAL, endpoint: 'https://models.example/v1', keyVariable: 'MY_API_KEY' }
    await expect(requestThreadTitle(remote, 'Hi', { fetch, env: { MY_API_KEY: 'k' } })).resolves.toMatchObject({ ok: true })
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: 'Bearer k' })

    fetch.mockClear()
    for (const [preferences, env] of [
      [remote, {}],
      [{ ...remote, keyVariable: '' }, {}],
      [{ ...remote, endpoint: 'http://models.example/v1' }, { MY_API_KEY: 'k' }],
      [{ ...remote, keyVariable: 'HOME' }, { HOME: '/home/me' }],
      [{ ...remote, endpoint: 'nonsense' }, { MY_API_KEY: 'k' }],
      [{ ...LOCAL, model: '' }, {}]
    ] as const) {
      await expect(requestThreadTitle(preferences, 'Hi', { fetch, env })).resolves.toMatchObject({ ok: false })
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reports a failed or empty answer', async () => {
    await expect(requestThreadTitle(LOCAL, 'Hi', { fetch: answer('x', 500), env: {} })).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('500')
    })
    await expect(requestThreadTitle(LOCAL, 'Hi', { fetch: answer(null), env: {} })).resolves.toMatchObject({ ok: false })
    const offline = vi.fn<typeof fetch>(async () => {
      throw new Error('offline')
    })
    await expect(requestThreadTitle(LOCAL, 'Hi', { fetch: offline, env: {} })).resolves.toMatchObject({ ok: false })
  })
})
