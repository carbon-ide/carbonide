import { expect, it } from 'vitest'
import { isSearchRequest } from './search'

it('takes the text of one line only', () => {
  const request = { root: '/work/app', text: 'a b', matchCase: false, wholeWord: false }
  expect(isSearchRequest(request)).toBe(true)
  for (const text of ['', '\n', '\r', 'a\nb']) {
    expect(isSearchRequest({ ...request, text })).toBe(false)
  }
})
