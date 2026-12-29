import {
  useId,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { Button, type ButtonKind } from './Button'
import { getFocusable, trapTabKey } from './overlay'

/** Long enough for a second press that was still meant for the dialog. */
const JUST_CLOSED_MS = 500
let closedAt = -Infinity

/** For something else that Escape closed, so a second press does not reach what is behind it. */
export function noteDialogClosed(): void {
  closedAt = Date.now()
}

/** Whether a key press can still be meant for a dialog that is gone. */
export function dialogJustClosed(): boolean {
  return Date.now() - closedAt < JUST_CLOSED_MS
}

export type DialogKind = 'confirm' | 'form'

export type DialogProps = {
  open: boolean
  title: string
  description?: string
  kind?: DialogKind
  confirmLabel?: string
  /** Null leaves the button out, for a dialog that only shows something. */
  cancelLabel?: string | null
  confirmKind?: ButtonKind
  onConfirm?: () => void
  onCancel?: () => void
  onOpenChange?: (open: boolean) => void
  inline?: boolean
  children?: ReactNode
  className?: string
}

export function Dialog({
  open,
  title,
  description,
  kind = 'confirm',
  confirmLabel,
  cancelLabel = 'Cancel',
  confirmKind,
  onConfirm,
  onCancel,
  onOpenChange,
  inline = false,
  children,
  className
}: DialogProps): ReactElement | null {
  const titleId = useId()
  const descriptionId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const resolvedConfirmLabel = confirmLabel ?? (kind === 'form' ? 'Save' : 'Delete')
  const resolvedConfirmKind = confirmKind ?? (kind === 'form' ? 'primary' : 'danger')

  // A layout effect, so a key press cannot come between the dialog on screen and its focus. CommandPalette does the
  // same: if only one of them did, a closing overlay could take the focus back from the one that takes its place.
  useLayoutEffect(() => {
    if (!open || inline) {
      return
    }

    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const root = dialogRef.current
    if (!root) {
      return
    }

    const focusable = getFocusable(root)
    ;(focusable[0] ?? root).focus()

    return () => {
      noteDialogClosed()
      previousFocus.current?.focus()
    }
  }, [open, inline])

  if (!open) {
    return null
  }

  const close = (): void => {
    onCancel?.()
    onOpenChange?.(false)
  }

  const confirm = (): void => {
    onConfirm?.()
    onOpenChange?.(false)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return
    }
    if (!inline && dialogRef.current) {
      trapTabKey(event.nativeEvent, dialogRef.current)
    }
  }

  const onBackdrop = (event: MouseEvent<HTMLDivElement>): void => {
    if (!inline && event.target === event.currentTarget) {
      close()
    }
  }

  const dialog = (
    <div
      className={['ui-dialog-layer', inline ? 'ui-dialog-layer--inline' : ''].filter(Boolean).join(' ')}
      onMouseDown={onBackdrop}
    >
      <div
        ref={dialogRef}
        className={['ui-dialog', `ui-dialog--${kind}`, className].filter(Boolean).join(' ')}
        role="dialog"
        aria-modal={inline ? undefined : true}
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="ui-dialog__header">
          <h2 id={titleId} className="ui-dialog__title">
            {title}
          </h2>
          {description ? (
            <p id={descriptionId} className="ui-dialog__description">
              {description}
            </p>
          ) : null}
        </div>
        {kind === 'form' ? <div className="ui-dialog__body">{children}</div> : null}
        <div className="ui-dialog__footer">
          {cancelLabel === null ? null : (
            <Button kind="secondary" onClick={close}>
              {cancelLabel}
            </Button>
          )}
          <Button kind={resolvedConfirmKind} onClick={confirm}>
            {resolvedConfirmLabel}
          </Button>
        </div>
      </div>
    </div>
  )

  if (inline || typeof document === 'undefined') {
    return dialog
  }

  return createPortal(dialog, document.body)
}
