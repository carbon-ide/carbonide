import { useId, type InputHTMLAttributes, type ReactElement, type Ref } from 'react'
import { MagnifyingGlassIcon } from './icons/Icon'

export type SearchFieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'size' | 'type'> & {
  label?: string
  ref?: Ref<HTMLInputElement>
}

export function SearchField({
  label = 'Search',
  id,
  className,
  placeholder = 'Search',
  ...rest
}: SearchFieldProps): ReactElement {
  const generatedId = useId()
  const inputId = id ?? generatedId
  const classes = ['ui-search', className].filter(Boolean).join(' ')

  return (
    <label className={classes} htmlFor={inputId}>
      <span className="ui-search__icon">
        <MagnifyingGlassIcon size={16} />
      </span>
      <span className="ui-visually-hidden">{label}</span>
      <input
        id={inputId}
        className="ui-search__input"
        type="search"
        placeholder={placeholder}
        {...rest}
      />
    </label>
  )
}
