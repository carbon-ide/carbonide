import { vi } from 'vitest'
import type { ChatApi, ChatEvent, ChatFile, FilesApi } from '../../shared/chat'
import { mediaKind } from '../../shared/chat'

export function fileOf(path: string, size = 1): ChatFile {
  const folder = path.endsWith('/')
  const clean = folder ? path.slice(0, -1) : path
  return {
    kind: folder ? 'folder' : (mediaKind(clean) ?? 'file'),
    path: clean,
    name: clean.split('/').at(-1) ?? clean,
    size: folder ? 0 : size
  }
}

export function stubChatApi() {
  const listeners = new Set<(event: ChatEvent) => void>()
  const api = {
    options: vi.fn<ChatApi['options']>(async () => []),
    limits: vi.fn<ChatApi['limits']>(async () => []),
    send: vi.fn<ChatApi['send']>(async () => ({ ok: true })),
    steer: vi.fn<ChatApi['steer']>(async () => ({ ok: true })),
    control: vi.fn<ChatApi['control']>(async () => ({ ok: true })),
    stop: vi.fn<ChatApi['stop']>(async () => ({ ok: true })),
    answer: vi.fn<ChatApi['answer']>(async () => ({ ok: true })),
    app: vi.fn<ChatApi['app']>(async () => ({ ok: true })),
    catalog: vi.fn<ChatApi['catalog']>(async () => ({ files: [], skills: [] })),
    folder: vi.fn<ChatApi['folder']>(async () => ({ files: [], more: false })),
    agents: vi.fn<ChatApi['agents']>(async () => []),
    agent: vi.fn<ChatApi['agent']>(async () => ({ ok: false, error: 'No agent is ready.' })),
    rewind: vi.fn<ChatApi['rewind']>(async () => ({ ok: true, note: null })),
    pickFiles: vi.fn<ChatApi['pickFiles']>(async () => []),
    onEvent: vi.fn<ChatApi['onEvent']>((listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    })
  }
  return { api, listeners }
}

/** Knows the folder `/tmp/designs` and saves every pasted file under `/saved`. */
export function stubFilesApi() {
  return {
    pathFor: vi.fn<FilesApi['pathFor']>(() => ''),
    describe: vi.fn<FilesApi['describe']>(async (paths) => ({
      files: paths.map((path) => fileOf(path === '/tmp/designs' ? `${path}/` : path)),
      errors: []
    })),
    save: vi.fn<FilesApi['save']>(async (name, data) => ({
      files: [fileOf(`/saved/${name}`, data.byteLength)],
      errors: []
    })),
    pick: vi.fn<FilesApi['pick']>(async () => ({ files: [], errors: [] })),
    export: vi.fn<FilesApi['export']>(async () => ({ ok: true })),
    preview: vi.fn<FilesApi['preview']>(async () => ({ ok: false, error: 'No preview.' })),
    stopPreview: vi.fn<FilesApi['stopPreview']>(async () => undefined),
    removeOld: vi.fn<FilesApi['removeOld']>(async () => undefined)
  }
}
