/** Tells one folder from another that is put at the same path later. */
export type FolderIdentity = {
  ino: string
  /** Null when the disk does not keep a creation time. */
  birthtime: string | null
}

export function isFolderIdentity(value: unknown): value is FolderIdentity {
  if (!value || typeof value !== 'object') {
    return false
  }
  const identity = value as Partial<FolderIdentity>
  return typeof identity.ino === 'string' && (identity.birthtime === null || typeof identity.birthtime === 'string')
}

/** True when the folder that is open now is the one that was saved. A folder that is not known matches nothing. */
export function matchesFolder(
  open: FolderIdentity | null | undefined,
  saved: FolderIdentity | null | undefined
): boolean {
  return Boolean(
    open && saved && open.ino === saved.ino && (saved.birthtime === null || open.birthtime === saved.birthtime)
  )
}
