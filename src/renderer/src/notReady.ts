import { VENDOR_LOGIN_HINTS, isVendorProvider, type AdapterDescriptor } from '../../shared/adapters'
import { providerLabel } from './modelChoice'

export function notReadyText({ provider, available, login }: AdapterDescriptor): string {
  const label = providerLabel(provider)
  if (login?.state === 'ready') {
    return available
      ? `${label} allows no permission mode that chat can use.`
      : `${label} is not available on this computer.`
  }
  return `${label}: ${login?.hint ?? (isVendorProvider(provider) ? VENDOR_LOGIN_HINTS[provider] : '')}`
}
