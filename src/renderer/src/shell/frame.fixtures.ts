import { vi } from 'vitest'
import type { CarbonideApi } from '../../../shared/ipc'

export function stubFrameApi(): CarbonideApi['frame'] {
  return {
    control: vi.fn(async () => undefined),
    edit: vi.fn(async () => undefined),
    isMaximized: vi.fn(async () => false),
    onMaximized: vi.fn(() => () => undefined)
  }
}
