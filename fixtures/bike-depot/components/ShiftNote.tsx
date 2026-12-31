'use client'

// A note for the next shift.
import { useState } from 'react'

export function ShiftNote() {
  const [text, setText] = useState('')
  const [savedText, setSavedText] = useState<string | null>(null)

  async function save() {
    const response = await fetch('/api/shift-notes', { method: 'POST', body: JSON.stringify({ text }) })
    if (response.ok) setSavedText(text)
  }

  return (
    <section>
      <textarea aria-label="Note" value={text} onChange={(event) => setText(event.target.value)} />
      <button onClick={save}>Save note</button>
      {savedText === text ?<p>Saved</p> : null}
    </section>
  )
}
