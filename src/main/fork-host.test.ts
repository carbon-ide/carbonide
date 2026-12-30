import { describe, expect, it, vi } from 'vitest'

const { fork } = vi.hoisted(() => ({
  fork: vi.fn(() => ({}))
}))

vi.mock('electron', () => ({
  utilityProcess: { fork },
  MessageChannelMain: class {}
}))

describe('forkUtilityHost', () => {
  it('passes the private runs folder to the host', async () => {
    const { forkUtilityHost } = await import('./host')
    forkUtilityHost('/tmp/host.js', '/tmp/carbonide-runs')
    expect(fork).toHaveBeenCalledWith(
      '/tmp/host.js',
      [],
      expect.objectContaining({
        env: expect.objectContaining({ CARBONIDE_AGENT_RUNS_DIR: '/tmp/carbonide-runs' })
      })
    )
  })
})
