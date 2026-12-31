import { describe, expect, it } from 'vitest'
import { createPattern } from './patterns'

describe('a pattern from the code', () => {
  it.each([
    ['a repeated group', '^(a+)+$'],
    ['many repeats', '^a*a*a*a*$'],
    ['many groups with a repeat', '^(.*|a)(.*|a)(.*|a)(.*|a)y$'],
    ['many repeats in nested groups', '^((.*|a)(.*|a)|b)((.*|a)(.*|a)|b)y$'],
    ['many optional parts', `^(${'a?'.repeat(40)})$`],
    ['many groups with alternatives', `^${'(a|a)'.repeat(40)}$`],
    ['a group that is not closed', '^(a']
  ])('is not used with %s', (_name, source) => {
    expect(createPattern(source)).toBeNull()
  })

  it.each([
    ['repeats in different alternatives', '^/(a.*|b.*|c.*|d.*|e.*)$', '/c1', '/f'],
    ['a usual matcher', '^/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|png|ico)).*)$', '/bikes', '/logo.png'],
    ['a few optional parts', '^/(?:en|de)?/?a+?b??$', '/en/aab', '/fr'],
    ['signs that mean themselves', '^\\*\\+[*+{]\\(\\*$', '*++(*', 'a']
  ])('is used with %s', (_name, source, yes, no) => {
    const pattern = createPattern(source)
    expect([pattern?.test(yes), pattern?.test(no)]).toEqual([true, false])
  })
})
