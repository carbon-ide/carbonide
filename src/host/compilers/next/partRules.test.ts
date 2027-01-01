import { describe, expect, it } from 'vitest'
import { groupOf, isBuildingBlock, isListed, isShownInstead, type FunctionFacts, type RunTime } from './partRules'

function facts(when: RunTime[], more: Partial<FunctionFacts> = {}, isUsed = true): FunctionFacts {
  return {
    isServerAction: false,
    runs: when.map((item) => ({ when: item, isUsed })),
    loads: false,
    sends: false,
    maySend: false,
    ...more
  }
}

describe('the group of a function', () => {
  it('is does for a server action, whenever it runs', () => {
    for (const when of ['made', 'event', 'later', 'unknown'] as const) {
      expect(groupOf(facts([when], { isServerAction: true, loads: true }))).toEqual({ group: 'does' })
    }
  })

  it('is none when it neither gets nor changes anything outside of the project', () => {
    expect(groupOf(facts(['made', 'event']))).toBeNull()
  })

  it('is does when it runs from an event and changes something', () => {
    expect(groupOf(facts(['event'], { sends: true }))).toEqual({ group: 'does' })
  })

  it('is reads when it is called while the page is made and its result is used', () => {
    expect(groupOf(facts(['made'], { loads: true }))).toEqual({ group: 'reads' })
    expect(groupOf(facts(['made', 'event'], { loads: true }))).toEqual({ group: 'reads' })
  })

  it('is does when it fits both', () => {
    expect(groupOf(facts(['made', 'event'], { loads: true, sends: true }))).toEqual({ group: 'does' })
  })

  it.each([
    ['result not used', facts(['made'], { loads: true }, false)],
    ['runs by itself', facts(['later'], { loads: true })],
    ['only reads after an event', facts(['event'], { loads: true })],
    ['may change something', facts(['event'], { loads: true, maySend: true })],
    ['handed over', facts(['unknown'], { sends: true })]
  ] as const)('is unclear, because: %s', (reason, item) => {
    expect(groupOf(item)).toEqual({ group: 'unclear', reason })
  })
})

describe('the components that are listed', () => {
  const component = { isDirect: false, isBlock: false, actsItself: false }

  it('are the ones that the page uses directly', () => {
    expect(isListed({ ...component, isDirect: true })).toBe(true)
    expect(isListed(component)).toBe(false)
  })

  it('are also the deeper ones and the building blocks that read or do something themselves', () => {
    expect(isListed({ ...component, actsItself: true })).toBe(true)
    expect(isListed({ isDirect: true, isBlock: true, actsItself: false })).toBe(false)
    expect(isListed({ isDirect: true, isBlock: true, actsItself: true })).toBe(true)
  })

  it('do not count what only says how it looks', () => {
    expect(isBuildingBlock('Button', 'components/Button.tsx')).toBe(true)
    expect(isBuildingBlock('SubmitButton', 'components/forms.tsx')).toBe(true)
    expect(isBuildingBlock('ThemePicker', 'components/ui/theme-picker.tsx')).toBe(true)
    expect(isBuildingBlock('OpenBikeButton', 'components/OpenBikeButton.tsx')).toBe(false)
    expect(isBuildingBlock('FactCard', 'components/cards.tsx')).toBe(false)
  })

  it.each([
    ['src/components/ui/theme-picker.tsx', true],
    ['packages/ui/src/theme-picker.tsx', true],
    ['src/shared/ui/ThemePicker.tsx', true],
    ['src/ui/ThemePicker.tsx', true],
    ['features/bikes/ui/ThemePicker.tsx', false],
    ['app/ui/ThemePicker.tsx', false]
  ])('tell the folder of the building blocks from other ui folders: %s', (file, isBlock) => {
    expect(isBuildingBlock('ThemePicker', file)).toBe(isBlock)
  })
})

describe('the files that are shown instead', () => {
  it('are loading, error and not-found in the folder of the page itself', () => {
    const page = 'app/bikes/[id]/page.tsx'
    for (const name of ['loading.tsx', 'error.js', 'not-found.tsx']) {
      expect(isShownInstead(`app/bikes/[id]/${name}`, page)).toBe(true)
    }
    expect(isShownInstead('app/bikes/loading.tsx', page)).toBe(false)
    expect(isShownInstead('app/bikes/[id]/layout.tsx', page)).toBe(false)
    expect(isShownInstead('app/bikes/[id]/template.tsx', page)).toBe(false)
  })
})
