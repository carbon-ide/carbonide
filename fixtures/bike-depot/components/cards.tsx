export function FactCard({ title, value }: { title: string; value: string }) {
  return (
    <section>
      <h2>{title}</h2>
      <p>{value}</p>
    </section>
  )
}

export function EmptyCard({ text }: { text: string }) {
  return <p className="empty">{text}</p>
}
