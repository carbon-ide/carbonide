import type { ReactElement } from 'react'
import type { SkillFileChange, SkillsCheck } from '../../shared/skills'
import type { Skills } from './skills'
import { Dialog } from './ui'

const ABOUT =
  'Coding agents write the short descriptions on your cards. These files tell them how, and when. Your agent does this work on your own plan. Carbonide itself sends no code anywhere.'

function describeChange({ action, older }: SkillFileChange): string {
  if (action === 'create') {
    return 'new file'
  }
  if (older) {
    return 'replaces the older Carbonide text'
  }
  return action === 'edit' ? 'adds this at the end' : 'replaces a different file that is already there'
}

export function SkillsDialog({ skills, hidden }: { skills: Skills; hidden: boolean }): ReactElement | null {
  const { asking, confirm, cancel } = skills
  if (!asking || hidden) {
    return null
  }
  const { kind, state } = asking
  if (kind === 'remove') {
    const locked = state.agentsLocked
    return (
      <Dialog
        // A dialog takes the focus only when it opens, so this one must not reuse the offer.
        key="remove"
        open
        kind="form"
        className="skills-dialog"
        title="Remove the brief skills?"
        description="This deletes the listed files, with any changes made to them. The briefs stay."
        confirmLabel="Remove files"
        confirmKind="danger"
        onConfirm={confirm}
        onCancel={cancel}
      >
        <ul className="skills-dialog__notes">
          {state.removals.map(({ path, action, differs }) => (
            <li key={path}>
              {action === 'edit' ? `${path} (only the Carbonide block)` : path}
              {differs ? <strong> differs from this version of Carbonide</strong> : null}
            </li>
          ))}
        </ul>
        {locked ? (
          <p className="skills-dialog__note">
            AGENTS.md is left alone, because {locked.reason}.
            {locked.textIn ? ` If ${locked.textIn} has the Carbonide text, take it out yourself.` : null}
          </p>
        ) : null}
      </Dialog>
    )
  }
  const pasteOnly = state.changes.length === 0
  return (
    <Dialog
      key="offer"
      open
      kind="form"
      className="skills-dialog"
      title={
        pasteOnly
          ? `Add the text to ${state.paste?.path ?? 'AGENTS.md'} yourself`
          : state.offer === 'update'
            ? 'Update the brief skills in this project?'
            : 'Add the brief skills to this project?'
      }
      description={ABOUT}
      confirmLabel={pasteOnly ? 'Done' : state.offer === 'update' ? 'Update files' : 'Add files'}
      cancelLabel={pasteOnly ? 'Close' : 'Not now'}
      onConfirm={confirm}
      onCancel={cancel}
    >
      <Offer state={state} />
    </Dialog>
  )
}

function Offer({ state }: { state: SkillsCheck }): ReactElement {
  return (
    <>
      {state.changes.map((change) => (
        // The pointers are what every agent loads, so they are open. The skills are long.
        <details key={change.path} className="skills-dialog__file" open={!change.path.startsWith('.carbon/')}>
          <summary>
            {change.path} <span>{describeChange(change)}</span>
          </summary>
          <pre>{change.text}</pre>
        </details>
      ))}
      {state.paste ? (
        <div className="skills-dialog__file">
          <p className="skills-dialog__note">
            Carbonide does not change AGENTS.md, because {state.paste.reason}. You can paste this text into{' '}
            {state.paste.path}:
          </p>
          <pre>{state.paste.text}</pre>
        </div>
      ) : null}
      {state.notices.length > 0 ? (
        <ul className="skills-dialog__notes">
          {state.notices.map((notice) => (
            <li key={notice}>{notice}</li>
          ))}
        </ul>
      ) : null}
    </>
  )
}
