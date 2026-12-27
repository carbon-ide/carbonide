import type { ReactElement } from 'react'
import type { AdapterUsageWindow } from '../../shared/adapters'
import { PROVIDER_LABELS } from '../../shared/chat'
import type { Thread } from '../../shared/threads'
import type { ModelChoices } from './modelChoice'
import { contextText, limitText } from './ModelPicker'
import { threadTitle } from './threads/model'
import { formatTime } from './threads/ThreadList'
import { Dialog } from './ui'

const NOT_REPORTED = 'Not reported'

function Limits({ windows }: { windows: AdapterUsageWindow[] }): ReactElement {
  return windows.length > 0 ? (
    <ul className="chat-rail__limits">
      {windows.map((window) => (
        <li key={window.label}>{limitText(window)}</li>
      ))}
    </ul>
  ) : (
    <>{NOT_REPORTED}</>
  )
}

/** The usage that the vendors reported, for the open thread and the other threads of the project. It only shows numbers. */
export function UsageDialog({
  thread,
  threads,
  models,
  onClose
}: {
  thread: Thread
  threads: Thread[]
  models?: Pick<ModelChoices, 'limits' | 'choice'>
  onClose: () => void
}): ReactElement {
  const { usage } = thread
  /** Read for the picked model, so they are newer than what came with a turn. */
  const current = models && models.limits.length > 0 ? models : null
  const provider = current?.choice?.provider ?? usage?.provider
  const reported = threads
    .flatMap((entry) => (entry.usage ? [{ entry, usage: entry.usage }] : []))
    .sort((left, right) => right.usage.at - left.usage.at)
  return (
    <Dialog
      open
      title="Usage"
      description="What the agents last reported. Carbonide does not estimate anything."
      kind="form"
      className="usage-dialog"
      confirmLabel="Done"
      cancelLabel={null}
      onOpenChange={onClose}
    >
      <dl className="usage-dialog__thread" aria-label="This thread">
        <dt>Context of this thread</dt>
        <dd>{usage?.context ? contextText(usage.context) : NOT_REPORTED}</dd>
        <dt>{provider ? `Limits of ${PROVIDER_LABELS[provider]}` : 'Limits'}</dt>
        <dd>
          <Limits windows={current?.limits ?? usage?.limits ?? []} />
        </dd>
      </dl>
      {reported.length > 0 ? (
        <table className="usage-dialog__history">
          <caption>Threads of this project</caption>
          <thead>
            <tr>
              <th scope="col">Thread</th>
              <th scope="col">Agent</th>
              <th scope="col">Context</th>
              <th scope="col">Limits at that time</th>
              <th scope="col">Reported</th>
            </tr>
          </thead>
          <tbody>
            {reported.map(({ entry, usage: { provider: by, context, limits, at } }) => (
              <tr key={entry.id}>
                <th scope="row">{threadTitle(entry)}</th>
                <td>{PROVIDER_LABELS[by]}</td>
                <td>{context ? contextText(context) : NOT_REPORTED}</td>
                <td>
                  <Limits windows={limits ?? []} />
                </td>
                <td>{formatTime(at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="chat-rail__hint">No thread of this project has reported its usage yet. It arrives with a turn.</p>
      )}
    </Dialog>
  )
}
