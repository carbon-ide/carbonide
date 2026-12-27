import { useEffect } from 'react'
import { stashedTexts } from './draft'
import { Galleries, shouldShowGalleries } from './Galleries'
import { ProductWindow } from './ProductWindow'

export function App(): React.JSX.Element {
  // Before the user can change a draft or a stash, so what is saved is all there is.
  useEffect(() => {
    window.carbonide?.files.removeOld(stashedTexts()).catch(() => undefined)
  }, [])

  if (shouldShowGalleries()) {
    return <Galleries />
  }

  return <ProductWindow />
}
