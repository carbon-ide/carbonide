import { describe, expect, it } from 'vitest'
import { fileHeaderDoc } from './docs'
import { parseFile } from './parse'

describe('doc comments', () => {
  it('reads the first sentence of JSDoc on functions, arrows, classes, and methods', () => {
    const parsed = parseFile(
      'lib/docs.ts',
      [
        '/** Greets a person. Extra detail. */',
        'export function greet(name: string) { return name }',
        '',
        '/** Adds two numbers. */',
        'export const add = (left: number, right: number) => left + right',
        '',
        '/** Renders a button. */',
        'export class Button {',
        '  /** Draws the label. */',
        '  render() { return null }',
        '}'
      ].join('\n')
    )

    expect(parsed.functions.find((fun) => fun.name === 'greet')?.doc).toBe('Greets a person.')
    expect(parsed.functions.find((fun) => fun.name === 'add')?.doc).toBe('Adds two numbers.')
    expect(parsed.classes[0]?.doc).toBe('Renders a button.')
    expect(parsed.functions.find((fun) => fun.name === 'render')?.doc).toBe('Draws the label.')
  })

  it('reads a file header comment and skips license, lint, and @ts- comments', () => {
    expect(
      parseFile(
        'lib/header.ts',
        ['/** Shared helpers for names. */', '', 'export function greet() { return null }'].join('\n')
      ).doc
    ).toBe('Shared helpers for names.')

    expect(
      parseFile(
        'lib/licensed.ts',
        [
          '/** Copyright 2026 Carbon. All rights reserved. */',
          '/* eslint-disable no-console */',
          '// @ts-nocheck',
          '/** Actual file docs. */',
          '',
          'export function greet() { return null }'
        ].join('\n')
      ).doc
    ).toBe('Actual file docs.')

    expect(
      parseFile(
        'lib/tagged.ts',
        ['/** @license MIT */', '/** Shared helpers. */', '', 'export function greet() { return null }'].join(
          '\n'
        )
      ).doc
    ).toBe('Shared helpers.')

    expect(
      parseFile(
        'lib/directive.ts',
        ['// @ts-nocheck', '', '// Shared helpers.', '', 'export const value = 1'].join('\n')
      ).doc
    ).toBe('Shared helpers.')

    expect(
      parseFile(
        'lib/adjacent.ts',
        ['// @ts-nocheck', '// Shared helpers.', '', 'export const value = 1'].join('\n')
      ).doc
    ).toBe('Shared helpers.')

    expect(
      parseFile(
        'lib/joined.ts',
        ['// Shared helpers', '// for names.', '', 'export const value = 1'].join('\n')
      ).doc
    ).toBe('Shared helpers for names.')

    expect(
      parseFile(
        'lib/notice.ts',
        [
          '// Copyright 2026 Carbon.',
          '// Permission is hereby granted, free of charge, to any person obtaining a copy.',
          '/** Shared helpers. */',
          '',
          'export const value = 1'
        ].join('\n')
      ).doc
    ).toBe('Shared helpers.')

    expect(
      parseFile(
        'components/Button.tsx',
        ['"use client";', '/** Client button. */', '', 'export function Button() { return null }'].join(
          '\n'
        )
      ).doc
    ).toBe('Client button.')

    expect(
      parseFile(
        'lib/cached.ts',
        ["'use cache'", '/** Cached loader. */', '', 'export function load() { return null }'].join('\n')
      ).doc
    ).toBe('Cached loader.')

    expect(
      parseFile(
        'lib/remote.ts',
        ["'use cache: remote'", '/** Remote cache. */', '', 'export function load() { return null }'].join('\n')
      ).doc
    ).toBe('Remote cache.')

    expect(
      parseFile(
        'components/Table.tsx',
        [
          "'use client'",
          "'use no memo'",
          '',
          '/** Virtualized table for the admin list. */',
          '',
          "import { useVirtualizer } from '@tanstack/react-virtual'"
        ].join('\n')
      ).doc
    ).toBe('Virtualized table for the admin list.')

    expect(
      parseFile(
        'next-env.d.ts',
        [
          '/// <reference types="next" />',
          '/// <reference types="next/image-types/global" />',
          '/** Generated Next types. */'
        ].join('\n')
      ).doc
    ).toBe('Generated Next types.')
  })

  it('keeps linked names and ignores tag-only comments', () => {
    const parsed = parseFile(
      'lib/links.ts',
      [
        '/** Wraps {@link fetchUser} with a cache. */',
        'export function wrap() { return null }',
        '',
        '/** @param {string} name */',
        'export function named(name: string) { return name }'
      ].join('\n')
    )
    expect(parsed.functions.find((fun) => fun.name === 'wrap')?.doc).toBe(
      'Wraps {@link fetchUser} with a cache.'
    )
    expect(parsed.functions.find((fun) => fun.name === 'named')?.doc).toBeNull()

    const tagged = parseFile(
      'lib/greet.ts',
      [
        '/** Greets a person. */',
        '/** @param {string} name */',
        'export function greet(name: string) { return name }'
      ].join('\n')
    )
    expect(tagged.functions[0]?.doc).toBe('Greets a person.')

    const wrapped = parseFile(
      'components/Modal.tsx',
      [
        "import * as Dialog from '@radix-ui/react-dialog'",
        '',
        '/** Thin wrapper around @radix-ui/react-dialog. */',
        'export function Modal() { return <Dialog.Root /> }',
        '',
        '/******************',
        ' * Session helpers',
        ' ******************/',
        '',
        'export function readSession() { return null }'
      ].join('\n')
    )
    expect(wrapped.functions.find((fun) => fun.name === 'Modal')?.doc).toBe(
      'Thin wrapper around @radix-ui/react-dialog.'
    )
    expect(wrapped.functions.find((fun) => fun.name === 'readSession')?.doc).toBeNull()
    expect(
      parseFile('lib/db.ts', ['/** Reads from @/lib/db. */', 'export function readDb() { return null }'].join('\n'))
        .functions[0]?.doc
    ).toBe('Reads from @/lib/db.')

    expect(parseFile('next.config.mjs', "/** @type {import('next').NextConfig} */\nconst nextConfig = {}\n").doc).toBeNull()

    expect(
      parseFile(
        'lib/abbrev.ts',
        ['/** Formats a value, e.g. a date. Extra detail. */', 'export function format() { return null }'].join(
          '\n'
        )
      ).functions[0]?.doc
    ).toBe('Formats a value, e.g. a date.')

    const described = parseFile(
      'lib/date.ts',
      '/** @description Formats a date for display. */\nexport function formatDate() { return null }\n'
    )
    expect([described.doc, described.functions[0]?.doc]).toEqual([null, 'Formats a date for display.'])
    expect(
      parseFile(
        'lib/date.ts',
        "/**\n * @file lib/date.ts\n * @description Date helpers for the blog.\n */\nimport { format } from 'date-fns'\n"
      ).doc
    ).toBe('Date helpers for the blog.')
    expect(
      parseFile('lib/date.ts', "/** @file lib/date.ts */\nimport { format } from 'date-fns'\n").doc
    ).toBeNull()

    expect(
      parseFile('server/trpc.ts', '/** 1. CONTEXT */\nexport const createContext = () => null\n').functions[0]
        ?.doc
    ).toBe('1. CONTEXT')
    expect(
      parseFile(
        'server/trpc.ts',
        "/** Don't edit this file, unless: 1. You want to change something. */\n\nexport const value = 1\n"
      ).doc
    ).toBe("Don't edit this file, unless: 1. You want to change something.")
    expect(
      parseFile(
        'lib/top.ts',
        ['/** Returns the top 10. Extra detail. */', 'export function top() { return null }'].join('\n')
      ).functions[0]?.doc
    ).toBe('Returns the top 10.')
  })

  it('does not treat a continued string as a file directive', () => {
    expect(
      parseFile(
        'lib/continued.ts',
        ["'use client' /** Internal calculation. */ .toUpperCase();", '/** Real header. */'].join('\n')
      ).doc
    ).toBeNull()
  })

  it('reads a header between a directive and an independent unary statement', () => {
    const doc = (...lines: string[]): string | null => parseFile('lib/worker.ts', lines.join('\n')).doc
    for (const statement of ['!startWorker()', '~startWorker()', '++count', '--count']) {
      expect(doc("'use client'", '/** Starts the worker. */', statement)).toBe('Starts the worker.')
    }
    expect(doc("'use client' /* starts", 'here */ !startWorker()', '/** Later. */')).toBe('starts here')
    for (const rest of ['.toUpperCase()', '!== mode', '!= mode', '+ mode', '- mode']) {
      expect(doc("'use client'", '/** Internal calculation. */', rest)).toBeNull()
    }
    expect(doc("'use client' /** Internal calculation. */ !.toUpperCase()")).toBeNull()
  })

  it('treats same-line as and satisfies as part of the directive string expression', () => {
    const doc = (...lines: string[]): string | null => parseFile('lib/mode.ts', lines.join('\n')).doc
    for (const rest of ['as const;', 'satisfies string;', 'as/* type */const;']) {
      expect(doc(`'use client' /** Internal calculation. */ ${rest}`)).toBeNull()
    }
    for (const statement of ['as(1)', 'satisfies(1)', 'assertReady()']) {
      expect(doc("'use client'", '/** Real header. */', statement)).toBe('Real header.')
    }
    expect(doc("'use client'; /** Real header. */ assertReady()")).toBe('Real header.')
  })

  it('keeps a file-tagged description off the declaration below it', () => {
    const docs = (...lines: string[]): Array<string | null | undefined> => {
      const parsed = parseFile('lib/date.ts', lines.join('\n'))
      return [parsed.doc, parsed.functions[0]?.doc]
    }
    const fn = 'export function formatDate() {}'
    for (const tag of ['@file lib/date.ts', '@fileoverview', '@overview']) {
      const header = [`/** ${tag}`, ' * @description Date helpers.', ' */']
      expect(docs(...header, fn)).toEqual(['Date helpers.', null])
      expect(docs(...header, 'export const formatDate = () => null')).toEqual(['Date helpers.', null])
      expect(docs(...header, '/** Formats a date. */', fn)).toEqual(['Date helpers.', 'Formats a date.'])
    }
    expect(docs('/** @file Date helpers. */', fn)).toEqual(['Date helpers.', null])
    for (const tag of ['@file lib/date.ts', '@fileoverview', '@overview']) {
      expect(docs('/** Date helpers.', ` * ${tag}`, ' */', fn)).toEqual(['Date helpers.', null])
    }
    expect(docs('/** Formats a date from an @file tag.', ' * @returns text', ' */', fn)).toEqual([
      null,
      'Formats a date from an @file tag.'
    ])
  })

  it('reads overload docs for quoted, private, numeric, and computed method names', () => {
    const doc = (signature: string, implementation = signature): string | null | undefined =>
      parseFile(
        'lib/api.ts',
        [
          'class Api {',
          '  /** Finds a user. */',
          `  ${signature}(id: string): string`,
          `  ${implementation}(id: string) { return id }`,
          '}'
        ].join('\n')
      ).functions[0]?.doc
    for (const name of ['getUser', "'get-user'", '#getUser', '42', '[Symbol.iterator]', "['get-user']"]) {
      expect(doc(name)).toBe('Finds a user.')
    }
    expect(doc("'get-user'", '"get-user"')).toBe('Finds a user.')
    expect(doc("'getUser'", 'getUser')).toBe('Finds a user.')
    expect(doc("'get-user'", "'get-post'")).toBeNull()
    expect(doc("'#getUser'", '#getUser')).toBeNull()
    expect(doc('[first]', '[second]')).toBeNull()
    expect(doc('[first]', 'first')).toBeNull()
    expect(doc('[Symbol.iterator]', '[Symbol . iterator]')).toBe('Finds a user.')
    expect(doc('[Symbol.iterator]', '[Symbol /* key */ .iterator]')).toBe('Finds a user.')
    expect(doc("[keys['a b']]", "[keys[ 'a b' ]]")).toBe('Finds a user.')
    expect(doc("[keys['a b']]", "[keys['a  b']]")).toBeNull()
    expect(doc('[Symbol.iterator]', '[Symbol.asyncIterator]')).toBeNull()
  })

  it('keeps prose that only mentions copyright, license, or eslint', () => {
    expect(
      parseFile(
        'components/Footer.tsx',
        [
          '/** Site footer with the copyright notice and social links. */',
          '',
          'export function Footer() { return null }'
        ].join('\n')
      ).doc
    ).toBe('Site footer with the copyright notice and social links.')

    expect(
      parseFile(
        'lib/license.ts',
        ['/** License key settings form. */', '', 'export const form = 1'].join('\n')
      )
        .doc
    ).toBe('License key settings form.')

    expect(
      parseFile(
        'lib/eslint.ts',
        ['/** ESLint rule for route names. */', '', 'export function rule() { return null }'].join('\n')
      ).doc
    ).toBe('ESLint rule for route names.')

    expect(
      parseFile('app/globals.css', ['/* stylelint-disable */', '/* Shared colors. */', 'body {}'].join('\n'))
        .doc
    ).toBe('Shared colors.')

    expect(
      parseFile(
        'lib/rules.ts',
        ['/* eslint react/prop-types: 0 */', '/** Real header. */', '', 'export const value = 1'].join('\n')
      ).doc
    ).toBe('Real header.')
    expect(
      parseFile(
        'lib/rules.ts',
        ['// oxlint-disable no-console', '/** Real header. */', '', 'export const value = 1'].join('\n')
      ).doc
    ).toBe('Real header.')
    expect(
      parseFile(
        'lib/rules.ts',
        ['/* istanbul ignore file */', '/** Real header. */', '', 'export const value = 1'].join('\n')
      ).doc
    ).toBe('Real header.')
    expect(
      parseFile(
        'app/page.tsx',
        [
          "// export const runtime = 'edge'",
          '/** Home page. */',
          '',
          'export default function Page() { return null }'
        ].join('\n')
      ).doc
    ).toBe('Home page.')
    expect(
      parseFile(
        'app/page.tsx',
        ['// app/page.tsx', '/** Home page. */', '', 'export default function Page() { return null }'].join(
          '\n'
        )
      ).doc
    ).toBe('Home page.')
    expect(
      parseFile(
        'src/app/page.tsx',
        ['// app/page.tsx', '/** Home page. */', '', 'export default function Page() { return null }'].join(
          '\n'
        )
      ).doc
    ).toBe('Home page.')
    expect(
      parseFile(
        'app/page.tsx',
        [
          '// apps/web/app/page.tsx',
          '/** Home page. */',
          '',
          "import { Hero } from '@/components/hero'"
        ].join('\n')
      ).doc
    ).toBe('Home page.')
    expect(
      parseFile(
        'app/page.tsx',
        ['// /app/page.tsx', '/** Home page. */', '', "import { Hero } from '@/components/hero'"].join('\n')
      ).doc
    ).toBe('Home page.')
    expect(
      parseFile(
        'app/layout.tsx',
        [
          '// import {',
          '//   Geist,',
          '//   Geist_Mono,',
          "// } from 'next/font/google'",
          '/** Root layout. */',
          "import './globals.css'"
        ].join('\n')
      ).doc
    ).toBe('Root layout.')
    expect(
      parseFile(
        'app/layout.tsx',
        [
          '// export const metadata = {',
          "//   title: 'Home'",
          '// }',
          '/** Root layout. */',
          "import './globals.css'"
        ].join('\n')
      ).doc
    ).toBe('Root layout.')
    expect(
      parseFile(
        'app/page.tsx',
        ["// 'use client'", '/** Home page. */', '', 'export default function Page() { return null }'].join(
          '\n'
        )
      ).doc
    ).toBe('Home page.')
    expect(
      parseFile(
        'app/layout.tsx',
        [
          "// const inter = Inter({ subsets: ['latin'] })",
          '/** Root layout. */',
          '',
          'export default function Layout() { return null }'
        ].join('\n')
      ).doc
    ).toBe('Root layout.')

    expect(
      parseFile(
        'lib/csv.ts',
        [
          '// import users from a CSV file',
          '// and skip the ones that already exist.',
          '',
          "import { parse } from 'csv-parse/sync'"
        ].join('\n')
      ).doc
    ).toBe('import users from a CSV file and skip the ones that already exist.')

    expect(
      parseFile(
        'lib/analytics.ts',
        [
          '// Sends page views to the analytics service, and makes sure we only',
          '// import the SDK in the browser.',
          '',
          'export function track() { return null }'
        ].join('\n')
      ).doc
    ).toBe(
      'Sends page views to the analytics service, and makes sure we only import the SDK in the browser.'
    )
  })

  it('caps a doc that has no sentence ending', () => {
    const body = 'x'.repeat(300)
    expect(parseFile('lib/long.ts', [`/** ${body} */`, '', 'export const value = 1'].join('\n')).doc).toBe(
      `${'x'.repeat(237)}...`
    )
    const spaced = `${'x'.repeat(240)} more`
    expect(parseFile('lib/long.ts', [`/** ${spaced} */`, '', 'export const value = 1'].join('\n')).doc).toBe(
      `${'x'.repeat(237)}...`
    )
  })

  it('returns null when a declaration or file has no usable comment', () => {
    const parsed = parseFile('lib/plain.ts', 'export function greet() { return null }\n')
    expect(parsed.doc).toBeNull()
    expect(parsed.functions[0]?.doc).toBeNull()
  })

  it('keeps a directive note, a banner, and a title from becoming the wrong doc', () => {
    expect(
      parseFile(
        'app/error.tsx',
        [
          "'use client' // Error boundaries must be Client Components",
          'export default function Error() { return null }'
        ].join('\n')
      ).doc
    ).toBeNull()

    expect(
      parseFile(
        'app/layout.tsx',
        [
          '/**',
          ' * Root layout',
          ' *',
          ' * Wraps every page with the theme and auth providers.',
          ' */',
          '',
          'export default function Layout() { return null }'
        ].join('\n')
      ).doc
    ).toBe('Root layout')

    expect(
      parseFile(
        'lib/auth.ts',
        ['// ==========', '// Auth helpers', '// ==========', '', 'export function login() { return null }'].join(
          '\n'
        )
      ).doc
    ).toBe('Auth helpers')

    expect(
      parseFile('lib/auth.ts', "/** Auth helpers. */\nimport { cookies } from 'next/headers'\n").doc
    ).toBe('Auth helpers.')
    expect(parseFile('lib/index.ts', "/** Public API. */\nexport * from './auth'\n").doc).toBe('Public API.')
    expect(parseFile('app/globals.css', '/* ===== Reset ===== */\nbody {}\n').doc).toBe('Reset')
    expect(parseFile('app/globals.css', '/*** Reset ***/\nbody {}\n').doc).toBe('Reset')
    expect(
      parseFile(
        'lib/date.ts',
        '/** Formats a date **/\nexport function formatDate() { return null }\n'
      ).functions[0]?.doc
    ).toBe('Formats a date')
    expect(
      parseFile('lib/auth.ts', '// ─── Auth helpers ───\nexport function login() { return null }\n').doc
    ).toBe('Auth helpers')
    expect(
      parseFile(
        'lib/headers.ts',
        '/** Parses the headers, or returns []. */\nexport function parseHeaders() { return [] }\n'
      ).functions[0]?.doc
    ).toBe('Parses the headers, or returns [].')
    expect(
      parseFile(
        'lib/headers.ts',
        '/**\n * Returns the items, or []\n * when the response is empty.\n */\nexport function items() { return [] }\n'
      ).functions[0]?.doc
    ).toBe('Returns the items, or [] when the response is empty.')
    expect(
      parseFile('lib/compare.ts', '/** Compares with === */\nexport function same() { return true }\n')
        .functions[0]?.doc
    ).toBe('Compares with ===')
    expect(
      parseFile(
        'app/layout.tsx',
        [
          '/**',
          ' * @description Root layout',
          ' *',
          ' * Wraps every page with the theme and auth providers.',
          ' */',
          'export default function Layout() { return null }'
        ].join('\n')
      ).functions[0]?.doc
    ).toBe('Root layout')
    expect(
      parseFile(
        'app/layout.tsx',
        [
          '/**',
          ' * @description Root layout',
          ' *',
          ' * Wraps every page with the theme and auth providers.',
          ' */',
          '',
          'export default function Layout() { return null }'
        ].join('\n')
      ).doc
    ).toBe('Root layout')

    expect(
      parseFile(
        'app/normalize.css',
        [
          '/*! normalize.css v8.0.1 | MIT License | github.com/necolas/normalize.css */',
          'html { line-height: 1.15 }'
        ].join('\n')
      ).doc
    ).toBeNull()
  })

  it('gives a comment beside a declaration to that declaration', () => {
    const attached = parseFile(
      'lib/date.ts',
      [
        '/** Formats a date for display. */',
        'export function formatDate(value: Date) { return value.toISOString() }',
        '',
        '/** Parses an ISO date. */',
        'export function parseDate(text: string) { return new Date(text) }'
      ].join('\n')
    )
    expect(attached.doc).toBeNull()
    expect(attached.functions.find((fun) => fun.name === 'formatDate')?.doc).toBe(
      'Formats a date for display.'
    )

    const header = parseFile(
      'lib/date.ts',
      [
        '/** File header. */',
        '',
        'export function formatDate(value: Date) { return value.toISOString() }'
      ].join('\n')
    )
    expect(header.doc).toBe('File header.')
    expect(header.functions[0]?.doc).toBeNull()
  })

  it('reads an overload doc when the implementation has none', () => {
    const parsed = parseFile(
      'lib/overloads.ts',
      [
        '/** Loads a value. */',
        'export function load(id: string): string',
        'export function load(id: string) { return id }',
        '',
        'export class Api {',
        '  /** Finds a user. */',
        '  getUser(id: string): string',
        '  getUser(id: string) { return id }',
        '}'
      ].join('\n')
    )
    expect(parsed.functions.find((fun) => fun.name === 'load')?.doc).toBe('Loads a value.')
    expect(parsed.functions.find((fun) => fun.name === 'getUser')?.doc).toBe('Finds a user.')
  })

  it('reads a declaration doc from a CRLF file', () => {
    const parsed = parseFile(
      'lib/date.ts',
      [
        '/** Formats a date for display. */',
        'export function formatDate(value: Date) { return value.toISOString() }'
      ].join('\r\n')
    )
    expect(parsed.doc).toBeNull()
    expect(parsed.functions[0]?.doc).toBe('Formats a date for display.')
  })

  it('reads @file and @fileoverview headers', () => {
    expect(
      parseFile(
        'lib/names.ts',
        ['/**', ' * @fileoverview Shared helpers for names.', ' */', '', 'export function greet() { return null }'].join(
          '\n'
        )
      ).doc
    ).toBe('Shared helpers for names.')
    expect(
      parseFile(
        'lib/names.ts',
        ['/** @file Shared helpers for names. */', '', 'export function greet() { return null }'].join('\n')
      ).doc
    ).toBe('Shared helpers for names.')
  })

  it('does not give a declaration comment to the file', () => {
    expect(parseFile('lib/types.ts', '/** A blog post. */\nexport interface Post { title: string }\n').doc).toBeNull()
    expect(
      parseFile(
        'app/page.tsx',
        '/** Revalidate every hour. */\nexport const revalidate = 3600\nexport default function Page() { return null }\n'
      ).doc
    ).toBeNull()

    const chart = parseFile(
      'components/Chart.tsx',
      [
        '/** Renders the chart. */',
        '// eslint-disable-next-line react/display-name',
        'export const Chart = () => null'
      ].join('\n')
    )
    expect(chart.doc).toBeNull()
    expect(chart.functions[0]?.doc).toBe('Renders the chart.')

    const later = parseFile(
      'lib/date.ts',
      ['import { x } from "./x"', '', '/** Formats a date. */', '', 'export function formatDate() { return x }'].join(
        '\n'
      )
    )
    expect(later.doc).toBeNull()
    expect(later.functions[0]?.doc).toBe('Formats a date.')
  })

  it('skips MPL and REUSE license headers', () => {
    expect(
      parseFile(
        'lib/mpl.ts',
        [
          '/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. */',
          '/** Real header. */',
          '',
          'export const value = 1'
        ].join('\n')
      ).doc
    ).toBe('Real header.')
    expect(
      parseFile(
        'lib/reuse.ts',
        [
          '// SPDX-FileCopyrightText: 2026 Acme Inc.',
          '// SPDX-License-Identifier: MIT',
          '/** Real header. */',
          '',
          'export const value = 1'
        ].join('\n')
      ).doc
    ).toBe('Real header.')
  })

  it('keeps a description that shares its comment with a license line', () => {
    const doc = (lines: string[]): string | null | undefined =>
      parseFile(
        'lib/date.ts',
        ['/**', ...lines.map((line) => ` * ${line}`), ' */', "import { format } from 'date-fns'"].join('\n')
      ).doc
    for (const license of [
      '@license MIT',
      '@copyright 2026 Acme',
      'SPDX-License-Identifier: MIT',
      'All rights reserved.'
    ]) {
      expect(doc(['Date helpers for the blog.', license])).toBe('Date helpers for the blog.')
      expect(doc(['@file Date helpers for the blog.', license])).toBe('Date helpers for the blog.')
    }
    expect(doc(['The MIT License (MIT)', '', 'Copyright (c) 2026 Acme'])).toBeNull()
    expect(doc(['This file is part of Acme.', '', 'Copyright (c) 2026 Acme'])).toBeNull()
    expect(doc(['Acme Date', 'Copyright (c) 2026 Acme'])).toBeNull()
    expect(doc(['@license MIT', 'Date helpers.'])).toBeNull()
  })

  it('does not read the opener of a legal header as a description', () => {
    const doc = (lines: string[], next = '/** Date helpers. */'): string | null | undefined =>
      parseFile('lib/date.ts', [...lines, next, "import { format } from 'date-fns'"].join('\n')).doc
    for (const header of [
      ['(C) Copyright IBM Corp. 2026', '', 'SPDX-License-Identifier: Apache-2.0'],
      ['(c) Acme Inc.', 'All rights reserved.'],
      ['© Acme Inc.', 'All rights reserved.'],
      ['Released under the MIT License.', 'Copyright (c) 2026 Acme'],
      ['This software is released under the MIT License.', 'Copyright (c) 2026 Acme'],
      ['ACME CONFIDENTIAL', 'Copyright (c) 2026 Acme'],
      ['ACME CONFIDENTIAL', '', 'Copyright (c) 2026 Acme'],
      ['ACME CONFIDENTIAL', '© Acme Inc.'],
      ['ACME CONFIDENTIAL', 'Do not share this file.', 'Copyright (c) 2026 Acme'],
      ['The MIT License (MIT)', '', 'Copyright (c) 2026 Acme'],
      ['(c) Acme Inc.'],
      ['ACME CONFIDENTIAL'],
      ['Acme Inc. CONFIDENTIAL AND PROPRIETARY'],
      ['Acme Confidential', 'Copyright (c) 2026 Acme'],
      ['Proprietary and confidential.', 'Copyright (c) 2026 Acme'],
      ['This file is confidential.', 'Copyright (c) 2026 Acme']
    ]) {
      const block = ['/*', ...header.map((line) => ` * ${line}`), ' */']
      const lines = header.map((line) => `// ${line}`.trimEnd())
      for (const comment of [block, lines]) {
        expect(doc(comment), comment.join('\n')).toBe('Date helpers.')
        expect(doc(comment, ''), comment.join('\n')).toBeNull()
      }
    }

    const title = ['/*', ' * Acme Date', ' *', ' * Copyright (c) 2026 Acme', ' */']
    expect(doc(title)).toBe('Date helpers.')
    for (const lines of [
      ['// Acme Date', '// Copyright (c) 2026 Acme'],
      ['// Acme Date', '//', '// Copyright (c) 2026 Acme']
    ]) {
      expect(doc(lines)).toBe('Date helpers.')
      expect(doc(lines, '')).toBe('Acme Date')
    }
    expect(doc(['// Formats dates for the blog.', '// Copyright (c) 2026 Acme'])).toBe(
      'Formats dates for the blog.'
    )
    expect(doc(['// Formats dates:', '// (a) short', '// (b) long', '// (c) Relative.'])).toBe(
      'Formats dates: (a) short (b) long (c) Relative.'
    )
    const described = ['/**', ' * Formats dates for the blog.', ' * @license MIT', ' */']
    expect(doc(described, '// Loaded first.')).toBe('Formats dates for the blog.')
  })

  it('keeps an unpunctuated description beside a license over a later comment', () => {
    const text = 'Dashboard page for store owners'
    for (const header of [
      `/**\n * ${text}\n * @license MIT\n */`,
      `/*\n * ${text}\n *\n * Copyright (c) 2026 Acme\n */`,
      `// ${text}\n// Copyright (c) 2026 Acme`,
      `// ${text}\n//\n// Copyright (c) 2026 Acme`
    ]) {
      expect(parseFile('lib/a.ts', `${header}\n\n// React\nimport 'react'`).doc, header).toBe(text)
    }
    const css = `/*\n * ${text}\n *\n * Copyright (c) 2026 Acme\n */\n/* Colors */\na {}`
    expect(fileHeaderDoc('app/theme.css', css)).toBe(text)
    for (const name of ['lodash v4.17.21', 'React Router for the Web']) {
      const header = `/*\n * ${name}\n * @license MIT\n */`
      expect(parseFile('lib/a.ts', `${header}\n\n// Date helpers.\nimport 'a'`).doc).toBe('Date helpers.')
    }
  })

  it('keeps a description that ends in the word confidential', () => {
    for (const text of [
      'Document sensitivity levels: PUBLIC, INTERNAL, or CONFIDENTIAL.',
      'Levels: PUBLIC, INTERNAL, CONFIDENTIAL',
      'Redacts fields that are marked as confidential.'
    ]) {
      expect(parseFile('lib/a.ts', `/** ${text} */\n\nexport const a = 1`).doc).toBe(text)
      const parsed = parseFile(
        'lib/a.ts',
        `import 'a'\n\n/**\n * ${text}\n * @license MIT\n */\nexport function run() { return null }`
      )
      expect(parsed.functions[0]?.doc).toBe(text)
    }
    const licensed = '/**\n * Redacts fields that are marked as confidential.\n * @license MIT\n */'
    expect(parseFile('lib/a.ts', `${licensed}\n\nexport const a = 1`).doc).toBe(
      'Redacts fields that are marked as confidential.'
    )
  })

  it('reads a very long comment in bounded time', () => {
    const doc = (body: string): string | null | undefined =>
      parseFile('lib/long.ts', `/** ${body} */\n\nimport 'a'`).doc
    const start = performance.now()
    expect(doc('e.g. '.repeat(40000))).toMatch(/\.\.\.$/)
    expect(doc(`Wide${' '.repeat(40000)}gap.`)).toBe('Wide')
    expect(doc(`Short. ${'More text. '.repeat(40000)}`)).toBe('Short.')
    expect(performance.now() - start).toBeLessThan(1000)
  })

  it('reads a long line comment block with many paragraphs in bounded time', () => {
    const doc = (paragraph: string): string | null | undefined =>
      parseFile('lib/long.ts', `${paragraph.repeat(10000)}\nimport 'a'`).doc
    const start = performance.now()
    expect(doc('// Acme Date\n//\n')).toBe('Acme Date')
    expect(doc('// Acme Date\n// const a = 1\n')).toBe('Acme Date')
    expect(performance.now() - start).toBeLessThan(2000)
  })

  it('skips contributor license agreement headers', () => {
    const apache = [
      'Licensed to the Apache Software Foundation (ASF) under one',
      'or more contributor license agreements.  See the NOTICE file',
      'distributed with this work for additional information'
    ]
    const elastic = [
      'Licensed to Elasticsearch B.V. under one or more contributor',
      'license agreements. Licensed under the Elastic License.'
    ]
    for (const header of [apache, elastic]) {
      const block = ['/*', ...header.map((line) => ` * ${line}`), ' */']
      const lines = header.map((line) => `// ${line}`)
      for (const comment of [block, lines]) {
        expect(
          parseFile(
            'lib/asf.ts',
            [...comment, '', '/** Real header. */', '', 'export const value = 1'].join('\n')
          ).doc
        ).toBe('Real header.')
      }
    }
  })

  it('skips commented-out declarations', () => {
    const doc = (lines: string[]): string | null | undefined =>
      parseFile('app/page.tsx', [...lines, "import Link from 'next/link'"].join('\n')).doc
    for (const code of [
      ['// function old() {}'],
      ['// async function load(id) {', '//   return id', '// }'],
      ['// function old () {', '//   return 1', '// }'],
      ['// function old(id: string): { id: string } {', '//   return { id }', '// }'],
      ['// function old(id: string): void;'],
      ['// function useTable<', '//   Row extends object,', '// >(rows: Row[]) {', '//   return rows', '// }'],
      ['// interface TableProps<', '//   Row extends object,', '// > {', '//   rows: Row[]', '// }'],
      ['// class Table<', '//   Row extends object,', '// > {', '//   rows: Row[] = []', '// }'],
      ['// class Old extends Base {', '//   id = 1', '// }'],
      ['// interface Props {', '//   title: string', '// }'],
      ['// type Props = { title: string }'],
      ['// type Size =', "//   | 'small'", "//   | 'large'"],
      ['// enum Size { Small }'],
      ["// import Link from 'next/link'", '//', '// interface Props {', '//   title: string', '// }']
    ]) {
      expect(doc(code)).toBeNull()
      expect(doc([...code, '', '/** Home page. */'])).toBe('Home page.')
    }
    for (const prose of [
      'function signatures (and types) for the API.',
      'class names for buttons.',
      'interface between the host and the renderer.',
      'type helpers for forms.'
    ]) {
      expect(doc([`// ${prose}`])).toBe(prose)
    }
    expect(doc(['// Caches the result of the', '// function getUser(id) for one request.'])).toBe(
      'Caches the result of the function getUser(id) for one request.'
    )
    expect(doc(['// function getUser(id) is cached', '// for one request.'])).toBe(
      'function getUser(id) is cached for one request.'
    )
  })

  it('reads an MDX comment after front matter', () => {
    expect(parseFile('content/intro.mdx', '{/* Product introduction. */}\n# Intro\n').doc).toBe(
      'Product introduction.'
    )
    expect(
      parseFile('content/intro.mdx', '---\ntitle: Intro\n---\n{/* Product introduction. */}\n# Intro\n').doc
    ).toBe('Product introduction.')
    expect(parseFile('content/intro.mdx', '{/** Product introduction. */}\n# Intro\n').doc).toBe(
      'Product introduction.'
    )
    expect(
      parseFile('content/intro.mdx', '{/**\n * Product introduction.\n * More detail.\n */}\n# Intro\n').doc
    ).toBe('Product introduction.')
  })

  it('gives a comment above the first statement to one node', () => {
    const fn = 'export function greet() { return null }'
    const docs = (...lines: string[]): Array<string | null | undefined> => {
      const parsed = parseFile('lib/greet.ts', lines.join('\n'))
      return [parsed.doc, parsed.functions[0]?.doc]
    }
    expect(docs('// Shared helpers.', fn)).toEqual(['Shared helpers.', null])
    expect(docs('/** @fileoverview Shared helpers. */', fn)).toEqual(['Shared helpers.', null])
    expect(docs('/** Shared helpers. */', "'use client'", fn)).toEqual(['Shared helpers.', null])
    expect(docs('/** Greets a person. */', '// TODO: translate', fn)).toEqual([null, 'Greets a person.'])
    expect(docs('/** Greets a person. */', '/* istanbul ignore next */', fn)).toEqual([
      null,
      'Greets a person.'
    ])
  })

  it('keeps a JSDoc header on a config file', () => {
    expect(
      parseFile(
        'tailwind.config.js',
        "/**\n * Theme for the marketing site.\n * @type {import('tailwindcss').Config}\n */\nmodule.exports = { content: [] }\n"
      ).doc
    ).toBe('Theme for the marketing site.')
    expect(parseFile('theme.ts', '/** Theme for the marketing site. */\nexport default { content: [] }\n').doc).toBe(
      'Theme for the marketing site.'
    )
    expect(
      parseFile(
        'next.config.mjs',
        "/**\n * Image hosts and redirects for the marketing site.\n * @type {import('next').NextConfig}\n */\nconst nextConfig = {}\n\nexport default nextConfig\n"
      ).doc
    ).toBe('Image hosts and redirects for the marketing site.')
    expect(
      parseFile('server.js', "/** Starts the server. */\nconst { createServer } = require('node:http')\n").doc
    ).toBe('Starts the server.')
  })

  it('reads a SassDoc header', () => {
    expect(parseFile('app/theme.scss', '/// Shared colors\n/// @group theme\n').doc).toBe('Shared colors')
  })

  it('skips a shebang before the file header', () => {
    expect(
      parseFile(
        'scripts/seed.mjs',
        '#!/usr/bin/env node\n/** Seeds the database. */\n\nimport { db } from "./db.mjs"\n'
      ).doc
    ).toBe('Seeds the database.')
  })

  it('does not take a typedef or callback comment as the next function doc', () => {
    const parsed = parseFile(
      'lib/users.js',
      [
        "import { db } from './db'",
        '',
        '/**',
        ' * A row in the users table.',
        ' * @typedef {{ id: string, name: string }} UserRow',
        ' */',
        '',
        'export async function listUsers() {',
        "  return db.query('select * from users')",
        '}'
      ].join('\n')
    )
    expect(parsed.functions[0]?.doc).toBeNull()

    const callback = parseFile(
      'lib/users.js',
      [
        '/**',
        ' * Called with a user row.',
        ' * @callback UserVisitor',
        ' */',
        'export function visitUsers() { return null }'
      ].join('\n')
    )
    expect(callback.functions[0]?.doc).toBeNull()

    const header = parseFile(
      'lib/users.js',
      [
        '/**',
        ' * A row in the users table.',
        ' * @typedef {{ id: string }} UserRow',
        ' */',
        '',
        'export function listUsers() { return null }'
      ].join('\n')
    )
    expect(header.doc).toBeNull()
    expect(header.functions[0]?.doc).toBeNull()
  })

  it('skips eslint globals, exported, noinspection, and deno lint headers', () => {
    expect(
      parseFile(
        'lib/maps.ts',
        [
          '/* global google */',
          '/** Map of store locations. */',
          '',
          "import { useEffect, useRef } from 'react'"
        ].join('\n')
      ).doc
    ).toBe('Map of store locations.')
    expect(
      parseFile(
        'lib/maps.ts',
        ['/* globals google, window */', '/** Map of store locations. */', '', 'export const value = 1'].join(
          '\n'
        )
      ).doc
    ).toBe('Map of store locations.')
    expect(
      parseFile(
        'lib/maps.ts',
        ['/* exported boot */', '/** Map of store locations. */', '', 'export const value = 1'].join('\n')
      ).doc
    ).toBe('Map of store locations.')
    expect(
      parseFile(
        'lib/maps.ts',
        [
          '// noinspection JSUnusedGlobalSymbols',
          '// Map of store locations.',
          '',
          'export const value = 1'
        ].join('\n')
      ).doc
    ).toBe('Map of store locations.')
    expect(
      parseFile(
        'supabase/functions/hello/index.ts',
        ['// deno-lint-ignore-file', '// Hello handler.', '', 'export const value = 1'].join('\n')
      ).doc
    ).toBe('Hello handler.')
    expect(parseFile('app/globals.css', '/* global styles */\nbody {}\n').doc).toBe('global styles')
  })
})
