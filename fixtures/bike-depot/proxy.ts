// Stops signed-out visitors before a depot page starts to load.
import { NextResponse, type NextRequest } from 'next/server'

export function proxy(request: NextRequest) {
  if (!request.cookies.has('depot-session')) {
    return NextResponse.redirect(new URL('/login', request.url))
  }
  return NextResponse.next()
}

export const config = {
  matcher: [
    '/stations/:path*',
    '/bikes/:path*',
    '/repairs/:path*',
    '/riders/:path*',
    '/reports/:path*',
    '/settings/:path*'
  ]
}
