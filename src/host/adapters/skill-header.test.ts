import { describe, expect, it } from 'vitest'
import { skillHeader } from './skill-header'

const read = (...lines: string[]) => skillHeader(['---', ...lines, '---', '', '# Body'].join('\n'), 'folder')
const description = (...lines: string[]): string => read('name: a', ...lines, 'license: MIT').description

describe('skillHeader', () => {
  it.each([
    ['a plain value', ['description: Review code.'], 'Review code.'],
    ['a plain value with a colon and a comment', ['description: Use when: C# code # not this'], 'Use when: C# code'],
    ['a plain value over several lines', ['description: Review', '  the code.', '', '  Then stop.'], 'Review the code.\nThen stop.'],
    ['a value that starts on the next line', ['description:', '  Review code.'], 'Review code.'],
    ['a value after a comment', ['description: # what it does', '  # and when', '  Review code.'], 'Review code.'],
    ['a value after a comment without indentation', ['description:', '# when', '  Review code.'], 'Review code.'],
    ['a value after several comments', ['description: # what', '', '# when', '  Review', '  code.'], 'Review code.'],
    ['a block after a comment without indentation', ['description:', '# when', '  |', '  Review', '  # the', '  code.'], 'Review\n# the\ncode.'],
    ['quotes after a comment without indentation', ['description:', '# when', '  "Review', '  # the code."'], 'Review # the code.'],
    ['a plain value that a comment ends', ['description: Review code.', '# not this', '  or this'], 'Review code.'],
    ['no value before a comment', ['description:', '# the license'], ''],
    ['single quotes', ["description: 'It''s # one' # not this"], "It's # one"],
    ['double quotes', ['description: "Say \\"hi\\"\\u0021 \\x41\\\\n"'], 'Say "hi"! A\\n'],
    ['long and short escapes', ['description: "\\U0001F680 Deploy \\u00E9\\x4a \\U0001f680"'], '🚀 Deploy éJ 🚀'],
    ['quotes over several lines', ['description: "Review', '  the \\', '  code."'], 'Review the code.'],
    ['quotes around only the first word', ['description: "Quick" and small'], '"Quick" and small'],
    ['a quote without an end', ["description: 'Quick"], "'Quick"],
    ['a folded block', ['description: >-', '  Review', '  the code.', '', '  Then stop.'], 'Review the code.\nThen stop.'],
    ['a folded block with a list', ['description: >', '  Use for:', '    - one', '    - two', '  Stop.'], 'Use for:\n  - one\n  - two\nStop.'],
    ['a literal block', ['description: |+', '  Review', '    # the', '  code.', ''], 'Review\n  # the\ncode.'],
    ['a block with an indentation', ['description: |2-', '    Review', '  code.'], 'Review\ncode.'],
    ['a block that starts on the next line', ['description:', '  >-', '  Review', '  code.'], 'Review code.'],
    ['a block that a comment with less indentation ends', ['description: |', '    Review', '    # the', '  # not this', '    code.'], 'Review\n# the'],
    ['a folded block with an indentation that a comment ends', ['description: >4', '    Review', '    code.', '   # not this'], 'Review code.'],
    ['a quoted key', ['"description": Review code.'], 'Review code.'],
    ['no value', ['description:'], ''],
    ['null', ['description: ~'], '']
  ])('reads %s', (_name, lines, expected) => {
    expect(description(...lines)).toBe(expected)
  })

  it('reads only keys of the top level', () => {
    expect(read('metadata:', '  name: inner', 'description: |', '  name: text', 'name: outer')).toEqual({
      name: 'outer',
      description: 'name: text'
    })
    expect(read('  # indented', '  name: outer', '  description: All of it.')).toEqual({
      name: 'outer',
      description: 'All of it.'
    })
  })

  it('reads a file from Windows', () => {
    expect(skillHeader('\uFEFF---\r\nname: a\r\ndescription: >-\r\n  Review\r\n  code.\r\n---\r\n', 'folder')).toEqual({
      name: 'a',
      description: 'Review code.'
    })
  })

  it.each([
    ['no header', '# Body'],
    ['an empty header', '---\n---\n'],
    ['a header without an end', '---\nname: a\n'],
    ['a header that is no YAML', '---\n{ [ :\n\t"\n---\n'],
    ['an empty name', '---\nname: ""\n---\n'],
    ['no name', '---\nlicense: MIT\n---\n']
  ])('uses the folder name with %s', (_name, text) => {
    expect(skillHeader(text, 'folder')).toEqual({ name: 'folder', description: '' })
  })

  const many = (text: string): string => text.repeat(250_000 / text.length)
  it.each([
    ['spaces before a line separator', `description:${many(' ')}\u2028x`, 'x'],
    ['spaces before a lone carriage return', `description:${many(' ')}\rx`, 'x'],
    ['spaces before the colon', `description${many(' ')}x`, ''],
    ['spaces before the key', `${many(' ')}x`, ''],
    ['spaces after a block sign', `description: |${many(' ')}x`, `|${many(' ')}x`],
    ['spaces after a closing quote', `description: "a"${many(' ')}x`, `"a"${many(' ')}x`],
    ['escapes without a closing quote', `description: "${many('\\a')}`, `"${many('\\a')}`],
    ['quotes without a closing quote', `description: '${many("''")}x`, `'${many("''")}x`],
    ['spaces after dashes', `---${many(' ')}x`, '']
  ])('reads a long line quickly with %s', (_name, line, expected) => {
    const start = performance.now()
    const found = skillHeader(`---\n${line}\n---\n`, 'folder').description
    expect(performance.now() - start).toBeLessThan(1000)
    // The message of a failed comparison would hold the whole line.
    expect(found === expected).toBe(true)
  })

  it('keeps a name on one line', () => {
    expect(read('name: |', '  Code', '  Review').name).toBe('Code Review')
  })
})
