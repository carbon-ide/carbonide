import { MAX_FILE_BYTES, type FilePreview, type FilesApi, type PreviewRequest } from '../../shared/chat'

/** How many files are read at once. */
export const MAX_MEDIA_READS = 3
/** What all of the pictures and videos of the transcripts can take together. */
export const MAX_MEDIA_BYTES = 4 * MAX_FILE_BYTES

/** What was read. Only a picture or a video has a URL, which points to its bytes. */
export type Media = { kind: FilePreview['kind'] | null; name: string; url: string | null }

type MediaFiles = Pick<FilesApi, 'preview' | 'stopPreview'>

type Entry = {
  files: MediaFiles
  request: PreviewRequest
  onChange: (media: Media | null) => void
  near: boolean
  /** So far away that nothing of it is kept, unless it plays. */
  far: boolean
  /** It plays, so it must not go away. */
  busy: boolean
  /** The id of the read that is under way. */
  reading: string | null
  media: Media | null
  /** Zero until the file was read once. */
  bytes: number
}

export type MediaEntry = {
  /** Near the visible part, so it is read. Away from it, a read that is not complete ends. */
  setNear: (near: boolean) => void
  /** Plays right now. */
  setBusy: (busy: boolean) => void
  /** Frees what was read, unless it plays. */
  free: () => void
  remove: () => void
}

/**
 * Reads the pictures and videos of the transcripts and keeps their bytes. It reads only a few at once, and never keeps
 * more than `maxBytes`. When the ones near the visible part need more than that, the last ones wait for room.
 */
export function createMediaStore({ maxReads = MAX_MEDIA_READS, maxBytes = MAX_MEDIA_BYTES } = {}) {
  /** In the order in which they came near. */
  const entries = new Set<Entry>()
  let reads = 0
  let kept = 0

  const drop = (entry: Entry): void => {
    const { media } = entry
    if (!media) {
      return
    }
    if (media.url) {
      URL.revokeObjectURL(media.url)
      kept -= entry.bytes
    }
    entry.media = null
    entry.onChange(null)
  }

  /** Frees others that are not near until these bytes fit. Frees nothing when that is not enough. */
  const makeRoom = (bytes: number): boolean => {
    const others = [...entries].filter((entry) => entry.media?.url && !entry.near && !entry.busy)
    if (kept - others.reduce((sum, entry) => sum + entry.bytes, 0) + bytes > maxBytes) {
      return false
    }
    for (const entry of others) {
      if (kept + bytes <= maxBytes) {
        break
      }
      drop(entry)
    }
    return true
  }

  const stopRead = (entry: Entry): void => {
    if (entry.reading !== null) {
      const { files, reading } = entry
      entry.reading = null
      files.stopPreview(reading).catch(() => undefined)
    }
  }

  const take = (entry: Entry, preview: FilePreview | null): void => {
    const name = preview?.name ?? entry.request.path
    if (!preview || !('data' in preview)) {
      entry.media = { kind: preview?.kind ?? null, name, url: null }
    } else {
      entry.bytes = preview.data.byteLength
      if (!makeRoom(entry.bytes)) {
        // It is read again once there is room.
        return
      }
      kept += entry.bytes
      entry.media = {
        kind: preview.kind,
        name,
        url: URL.createObjectURL(new Blob([preview.data], { type: preview.mimeType }))
      }
    }
    entry.onChange(entry.media)
  }

  const read = async (entry: Entry): Promise<void> => {
    const id = crypto.randomUUID()
    entry.reading = id
    reads += 1
    const result = await entry.files.preview({ ...entry.request, id }).catch(() => null)
    // A read that was stopped counts until it ended, because its bytes are there until then.
    reads -= 1
    if (entry.reading === id) {
      entry.reading = null
      take(entry, result?.ok ? result.preview : null)
    }
    readNext()
  }

  const readNext = (): void => {
    for (const entry of entries) {
      if (reads >= maxReads) {
        return
      }
      if (entry.near && entry.reading === null && !entry.media && makeRoom(entry.bytes)) {
        void read(entry)
      }
    }
  }

  return {
    add: (files: MediaFiles, request: PreviewRequest, onChange: Entry['onChange']): MediaEntry => {
      const entry: Entry = {
        files,
        request,
        onChange,
        near: false,
        far: false,
        busy: false,
        reading: null,
        media: null,
        bytes: 0
      }
      return {
        setNear: (near) => {
          if (near === entry.near) {
            return
          }
          entry.near = near
          // The two observers report in any order, so what is no longer near can be known as far already.
          if (near) {
            entry.far = false
          }
          // The end of the list has what was near last, so the oldest ones are freed first.
          entries.delete(entry)
          entries.add(entry)
          if (!near) {
            stopRead(entry)
          }
          readNext()
        },
        setBusy: (busy) => {
          entry.busy = busy
          if (!busy && entry.far) {
            drop(entry)
          }
          readNext()
        },
        free: () => {
          entry.far = true
          if (!entry.busy) {
            drop(entry)
            readNext()
          }
        },
        remove: () => {
          entries.delete(entry)
          entry.onChange = () => undefined
          stopRead(entry)
          drop(entry)
          readNext()
        }
      }
    },
    keptBytes: (): number => kept
  }
}

/** All transcripts share one, so the limits are for the whole window. */
export const mediaStore = createMediaStore()

type Watched = { setNear: (near: boolean) => void; onFar: () => void }

/** Loads within one screen of the visible part, and frees behind three, so a small scroll does not read a file again. */
const NEAR = '100% 0px'
const FAR = '300% 0px'

let watched: { elements: Map<Element, Watched>; near: IntersectionObserver; far: IntersectionObserver } | null = null

function startWatching(): NonNullable<typeof watched> {
  const elements = new Map<Element, Watched>()
  const observe = (margin: string, onEntry: (target: Watched, inside: boolean) => void): IntersectionObserver => {
    // A transcript scrolls inside of the window, and `rootMargin` alone does not reach into such an area. The types do
    // not know `scrollMargin` yet.
    const options: IntersectionObserverInit & { scrollMargin: string } = { rootMargin: margin, scrollMargin: margin }
    return new IntersectionObserver((changes) => {
      for (const { target, isIntersecting } of changes) {
        const entry = elements.get(target)
        if (entry) {
          onEntry(entry, isIntersecting)
        }
      }
    }, options)
  }
  return {
    elements,
    near: observe(NEAR, (entry, inside) => entry.setNear(inside)),
    far: observe(FAR, (entry, inside) => {
      if (!inside) {
        entry.onFar()
      }
    })
  }
}

/** Says when an element comes near the visible part and when it is far away. Returns how to end it. */
export function watchDistance(element: Element, target: Watched): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    target.setNear(true)
    return () => undefined
  }
  watched ??= startWatching()
  const { elements, near, far } = watched
  elements.set(element, target)
  near.observe(element)
  far.observe(element)
  return () => {
    elements.delete(element)
    near.unobserve(element)
    far.unobserve(element)
    if (elements.size === 0) {
      near.disconnect()
      far.disconnect()
      watched = null
    }
  }
}
