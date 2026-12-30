'use client'

// A note for the next shift.
import { useState } from 'react'

export function ShiftNote() {
  const [text, setText] = useState('')
  const [saved, setSaved] = useState(false)

  async function save() {
    const response = await fetch('/api/shift-notes', { method: 'POST', body: JSON.stringify({ text }) })
    setSaved(response.ok)
  }

  return (
    <section>
      <textarea aria-label="Note" value={text} onChange={(event) => { setText(event.target.value); setSaved(false) }} />
      <button onClick={save}>Save note</button>
      {saved ? <p>Saved</p> : null}
    </section>
  )
}
