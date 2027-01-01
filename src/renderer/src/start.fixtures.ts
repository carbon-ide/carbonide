import { vi } from 'vitest'
import type { StartApi } from '../../shared/start'

/** Puts new projects in `/home/me/projects`. */
export function stubStartApi() {
  return {
    recents: vi.fn<StartApi['recents']>(async () => []),
    forget: vi.fn<StartApi['forget']>(async () => []),
    folder: vi.fn<StartApi['folder']>(async () => ({ path: '/home/me/projects', label: '~/projects' })),
    pickFolder: vi.fn<StartApi['pickFolder']>(async () => ({ path: '/work', label: '/work' })),
    plan: vi.fn<StartApi['plan']>(async (name) => ({ ok: true, path: `/home/me/projects/${name}` })),
    create: vi.fn<StartApi['create']>(async (root) => ({ ok: true, root })),
    clone: vi.fn<StartApi['clone']>(async (_address, root) => ({ ok: true, root })),
    cancelClone: vi.fn<StartApi['cancelClone']>(async () => undefined),
    onCloneProgress: vi.fn<StartApi['onCloneProgress']>(() => () => undefined),
    sample: vi.fn<StartApi['sample']>(async () => ({ ok: true, root: '/home/me/projects/bike-depot' })),
    openDropped: vi.fn<StartApi['openDropped']>(async () => ({ ok: true, root: '/tmp/dropped' }))
  }
}
