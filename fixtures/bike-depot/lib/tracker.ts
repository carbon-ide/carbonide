// The tracker company knows where every bike is.
export type Position = { bikeId: string; street: string; seenAt: string }

export async function getPosition(bikeId: string): Promise<Position | null> {
  const response = await fetch('https://tracker.example.com/v1/positions')
  if (!response.ok) {
    return null
  }
  const positions = (await response.json()) as Position[]
  return positions.find((position) => position.bikeId === bikeId) ?? null
}
