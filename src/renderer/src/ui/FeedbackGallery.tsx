import { useState, type ReactElement } from 'react'
import { Badge } from './Badge'
import { EmptyState } from './EmptyState'
import { Spinner } from './Spinner'
import { Status } from './Status'

export function FeedbackGallery(): ReactElement {
  const [created, setCreated] = useState(false)

  return (
    <section className="forms-gallery feedback-gallery" aria-labelledby="feedback-gallery-title">
      <h1 id="feedback-gallery-title">A4.F2 — Feedback & status</h1>
      <p className="forms-gallery__lead">
        Badge · Spinner · Status · EmptyState — icons 12/16/20
      </p>

      <section className="forms-gallery__section">
        <h2>Badge (radius 6 · meta 11)</h2>
        <div className="feedback-gallery__panel">
          <div className="forms-gallery__row">
            <Badge>Neutral</Badge>
            <Badge tone="accent">Accent</Badge>
            <Badge tone="success">Success</Badge>
            <Badge tone="warning">Warning</Badge>
            <Badge tone="danger">Danger</Badge>
          </div>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>Spinner (Sm 12 · Md 16 · Lg 20)</h2>
        <div className="feedback-gallery__panel">
          <div className="forms-gallery__row">
            <Spinner size="sm" />
            <Spinner size="md" />
            <Spinner size="lg" />
          </div>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>Status (shell line · icon 12)</h2>
        <div className="feedback-gallery__panel">
          <div className="feedback-gallery__status">
            <Status kind="idle" />
            <Status kind="ready" />
            <Status kind="running" />
            <Status kind="warning" />
            <Status kind="error" />
          </div>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>EmptyState (icon + title 16 + body 13 + primary CTA)</h2>
        <div className="feedback-gallery__panel">
          <EmptyState
            title="No nodes yet"
            description="Create a node to start the graph."
            actionLabel="New node"
            onAction={() => setCreated(true)}
          />
        </div>
        <p className="forms-gallery__code" role="status">
          {created ? 'node created' : ''}
        </p>
      </section>
    </section>
  )
}
