import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Loads a value again for each new `version`. The last one stays on screen in the meantime, but not that of another
 * `key`. Only one request runs at a time, because an agent at work can change the version many times a second.
 */
export function useLoaded<Value>(
  load: () => Promise<Value>,
  key: string,
  version: unknown
): { value: Value | null } {
  const [loaded, setLoaded] = useState<{ key: string; value: Value } | null>(null)
  const latest = useRef({ load, key })
  latest.current = { load, key }
  const work = useRef({ busy: false, again: false, alive: true })

  const reload = useCallback((): void => {
    const state = work.current
    if (state.busy) {
      state.again = true
      return
    }
    const { load: read, key: wanted } = latest.current
    const done = (): void => {
      state.busy = false
      if (state.again && state.alive) {
        state.again = false
        reload()
      }
    }
    state.busy = true
    read().then(
      (value) => {
        if (state.alive && latest.current.key === wanted) {
          setLoaded({ key: wanted, value })
        }
        done()
      },
      done
    )
  }, [])

  useEffect(() => {
    const state = work.current
    state.alive = true
    return () => {
      state.alive = false
    }
  }, [])
  useEffect(reload, [reload, key, version])

  return { value: loaded?.key === key ? loaded.value : null }
}
