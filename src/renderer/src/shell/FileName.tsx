import type { ReactElement } from 'react'

/** The name of a file and then its folder, because many files of an app have the same name. */
export function FileName({ path }: { path: string }): ReactElement {
  const cut = path.lastIndexOf('/')
  return (
    <>
      {path.slice(cut + 1)}
      {cut > 0 ? <span className="files-panel__folder"> {path.slice(0, cut)}</span> : null}
    </>
  )
}
