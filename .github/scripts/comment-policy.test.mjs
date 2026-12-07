import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./comment-policy.mjs', import.meta.url))

function repository(t, files) {
  const cwd = mkdtempSync(join(tmpdir(), 'flock-comments-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  const write = (path, content) => {
    const target = join(cwd, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  git('init', '--quiet')
  for (const [path, content] of Object.entries(files)) write(path, content)
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'baseline')
  const run = (mode, ...args) =>
    spawnSync(process.execPath, [script, mode, ...args], {
      cwd,
      encoding: 'utf8',
    })
  return { git, write, run }
}

test('inventory identifies comments in source and embedded blocks without counting literals', (t) => {
  const repo = repository(t, {
    'example.ts': 'const url = "https://example.org"\nconst pat = /[//]/\n// JS comment\n',
    'example.py': 'text = """\n# inside a string\n"""\nx = 1  # inline Python\n',
    'example.vue':
      '<!-- component -->\n<template><div><!-- template --></div></template>\n' +
      '<script setup lang="ts">const n: number = 1 // Vue script\n</script>\n' +
      '<style>.a { color: /* Vue style */ red; }</style>\n',
    'example.html': '<!-- HTML --><script>const text = "<!-- literal -->"; // embedded\n</script>',
    'example.css': '.a { content: "/* literal */"; color: /* CSS */ red; }\n',
  })

  const result = repo.run('inventory')
  assert.equal(result.status, 0, result.stderr)
  const comments = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.deepEqual(
    comments.map(({ path, start, text, standalone }) => [path, start, text, standalone]),
    [
      ['example.css', 1, '/* CSS */', false],
      ['example.html', 1, '<!-- HTML -->', false],
      ['example.html', 1, '// embedded', false],
      ['example.py', 4, '# inline Python', false],
      ['example.ts', 3, '// JS comment', true],
      ['example.vue', 1, '<!-- component -->', true],
      ['example.vue', 2, '<!-- template -->', false],
      ['example.vue', 3, '// Vue script', false],
      ['example.vue', 5, '/* Vue style */', false],
    ],
  )
})

test('check rejects ordinary prose and untagged JSDoc while preserving directives and licenses', (t) => {
  const repo = repository(t, {
    'apps/flock_control/shared.py': '#!/usr/bin/env python3\nsample = "а"  # noqa: RUF001\n',
    'packages/core/src/env.d.ts': '/// <reference types="vite/client" />\n',
    'packages/core/src/shared.ts':
      '/* SPDX-License-Identifier: AGPL-3.0-or-later */\n' +
      '// SAFETY: validated at boundary\n' +
      '// oxlint-disable-next-line no-unused-vars\n' +
      '/** @type {number} */\n' +
      'export const count = 1\n' +
      '/** Plain prose JSDoc */\n' +
      'export const badDoc = 2\n' +
      '// Ordinary prose\n',
    'packages/core/src/Attribute.vue': '<template><div :title="&quot;/* literal */&quot;" /></template>',
    'apps/flock_control/shared.html': '<!--[if mso]><table></table><![endif]-->',
  })
  const result = repo.run('check')
  assert.equal(result.status, 1)
  assert.equal(
    result.stderr.trim(),
    'packages/core/src/shared.ts:6: ordinary code comments are prohibited\n' +
      'packages/core/src/shared.ts:8: ordinary code comments are prohibited',
  )

  repo.write(
    'packages/core/src/shared.ts',
    '/* SPDX-License-Identifier: AGPL-3.0-or-later */\n' +
      '// SAFETY: validated at boundary\n' +
      '// oxlint-disable-next-line no-unused-vars\n' +
      '/** @type {number} */\n' +
      'export const count = 1\n',
  )
  const clean = repo.run('check')
  assert.equal(clean.status, 0, clean.stderr)
})

test('inventory catches Vue expression comments and scans conditional Jinja scripts', (t) => {
  const repo = repository(t, {
    'example.vue':
      '<template><div :title="&quot;sample&quot; + /* binding */ name">' +
      '{{ &quot;sample&quot; + /* interpolation */ name }}</div></template>',
    'apps/flock_control/example.html':
      '<script>const opts = [{% if enabled %}"enabled" /* enabled */{% else %}"disabled" /* disabled */{% endif %}];</script>',
  })
  const result = repo.run('inventory')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(
    result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).text),
    ['/* enabled */', '/* disabled */', '/* binding */', '/* interpolation */'],
  )
})
