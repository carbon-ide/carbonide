/** Rides of each day, as bars. */
export function RideChart({ days }: { days: number[] }) {
  const most = Math.max(1, ...days)
  return (
    <div role="img" aria-label="Rides of each day">
      {days.map((rides, day) => (
        <span key={day} style={{ height: `${(rides / most) * 100}%` }} />
      ))}
    </div>
  )
}
