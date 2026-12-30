type Router = { push: (address: string) => void }

/** Asks before a half-filled form is lost. */
export function leaveForm(router: Router, address: string) {
  if (window.confirm('Leave without saving?')) {
    router.push(address)
  }
}
