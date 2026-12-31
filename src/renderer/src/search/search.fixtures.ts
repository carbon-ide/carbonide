import { vi } from 'vitest'
import type { SearchApi } from '../../../shared/search'

/** A search that finds nothing until a test says otherwise. */
export function stubSearchApi() {
  return {
    find: vi.fn<SearchApi['find']>(async () => ({ ok: true, files: [], more: false, tooLarge: 0 })),
    cancel: vi.fn<SearchApi['cancel']>(async () => undefined)
  }
}
