// Messages from the office. Each one says itself which page it opens.
import Link from 'next/link'
import { getNotices } from '@/lib/notices'

export async function Notices() {
  const notices = await getNotices()
  return (
    <ul>
      {notices.map((notice) => (
        <li key={notice.id}>
          <Link href={notice.address}>{notice.text}</Link>
        </li>
      ))}
    </ul>
  )
}
