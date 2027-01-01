import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import { DecodingMode, EntityDecoder, htmlDecodeTree } from 'entities/decode'
import { parse as parseHtml } from 'parse5'
import { Input } from 'postcss'
import tokenizeCss from 'postcss/lib/tokenize'
import ts from 'typescript'
import { parse as parseVue } from 'vue/compiler-sfc'

const scriptExtensions = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'])
const skipped = /^tools\/oxlint\/anti-slop\//
const supported = (path) =>
  !skipped.test(path) && (scriptExtensions.has(extname(path)) || /\.(py|vue|html|css)$/.test(path))

function pythonComments(files) {
  if (!files.length) return {}
  return JSON.parse(
    execFileSync(
      'python3',
      [
        '-c',
        `import io, json, sys, tokenize
out = {}
for p, src in json.load(sys.stdin):
    lines = io.StringIO(src).readlines()
    try:
        out[p] = [[t.start[0], t.start[0], t.string, not lines[t.start[0] - 1][:t.start[1]].strip()]
                  for t in tokenize.generate_tokens(iter(lines).__next__) if t.type == tokenize.COMMENT]
    except (tokenize.TokenError, IndentationError) as err:
        raise SystemExit(f"{p}: {err}")
json.dump(out, sys.stdout)`,
      ],
      { input: JSON.stringify(files), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    ),
  )
}

function decodeExpression(source, mode) {
  const positions = []
  let content = ''
  let decoded = ''
  const decoder = new EntityDecoder(htmlDecodeTree, (cp) => { decoded += String.fromCodePoint(cp) })
  for (let i = 0; i < source.length;) {
    let length = 0
    decoded = ''
    if (source[i] === '&') {
      decoder.startEntity(mode)
      length = decoder.write(source, i + 1)
      if (length < 0) length = decoder.end()
    }
    if (!length) decoded = source[i]
    content += decoded
    for (let u = 0; u < decoded.length; u++) positions.push(i)
    i += length || 1
  }
  positions.push(source.length)
  return { content, positions }
}

const SCRIPT_KIND = {
  js: ts.ScriptKind.JS, mjs: ts.ScriptKind.JS, cjs: ts.ScriptKind.JS,
  jsx: ts.ScriptKind.JSX, ts: ts.ScriptKind.TS, mts: ts.ScriptKind.TS, cts: ts.ScriptKind.TS, tsx: ts.ScriptKind.TSX,
}

function scanScript(content, offset, language, add, positions) {
  const kind = SCRIPT_KIND[language] ?? ts.ScriptKind.TS
  const file = ts.createSourceFile(`f.${language}`, content, ts.ScriptTarget.Latest, true, kind)
  const jsxText = []
  const collectJsxText = (node) => {
    if (node.kind === ts.SyntaxKind.JsxText || node.kind === ts.SyntaxKind.JsxTextAllWhiteSpaces) {
      jsxText.push([node.pos, node.end])
      return
    }
    ts.forEachChild(node, collectJsxText)
  }
  if (kind === ts.ScriptKind.JSX || kind === ts.ScriptKind.TSX) collectJsxText(file)
  const inJsxText = (pos) => jsxText.some(([s, e]) => pos >= s && pos < e)
  const seen = new Set()
  const record = (ranges) => {
    for (const r of ranges ?? []) {
      if (seen.has(r.pos) || inJsxText(r.pos)) continue
      seen.add(r.pos)
      add(offset + (positions?.[r.pos] ?? r.pos), offset + (positions?.[r.end] ?? r.end))
    }
  }
  const visit = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return
    record(ts.getLeadingCommentRanges(content, node.pos))
    record(ts.getTrailingCommentRanges(content, node.end))
    for (const child of node.getChildren(file)) visit(child)
  }
  visit(file)
}

function scan(path, source) {
  const comments = []
  const lineStarts = [0, ...Array.from(source.matchAll(/\n/g), ({ index }) => index + 1)]
  const lineAt = (offset) => {
    let low = 0
    let high = lineStarts.length
    while (low + 1 < high) {
      const mid = (low + high) >>> 1
      if (lineStarts[mid] <= offset) low = mid
      else high = mid
    }
    return low + 1
  }
  const add = (start, end) => {
    const first = lineAt(start)
    const last = lineAt(end - 1)
    const standalone =
      !source.slice(lineStarts[first - 1], start).trim() &&
      !source.slice(end, lineStarts[last] ?? source.length).trim()
    comments.push([first, last, source.slice(start, end), standalone])
  }
  const style = (content, offset) => {
    const tok = tokenizeCss(new Input(content))
    while (!tok.endOfFile()) {
      const [type, , start, end] = tok.nextToken()
      if (type === 'comment') add(offset + start, offset + end + 1)
    }
  }
  const html = (node, markup) => {
    const loc = node.sourceCodeLocation
    if (node.nodeName === '#comment') add(loc.startOffset, loc.endOffset)
    if (loc?.endTag && (node.tagName === 'script' || node.tagName === 'style')) {
      const start = loc.startTag.endOffset
      const content = markup.slice(start, loc.endTag.startOffset)
      const type = node.attrs.find(({ name }) => name === 'type')?.value
      if (node.tagName === 'style' && (!type || type === 'text/css')) style(content, start)
      if (node.tagName === 'script' && (!type || /^(module|(?:text|application)\/(?:java|ecma)script)$/.test(type))) {
        scanScript(content, start, 'js', add)
      }
    }
    for (const child of node.childNodes ?? []) html(child, markup)
    if (node.content) html(node.content, markup)
  }

  const ext = extname(path)
  if (ext === '.vue') {
    const { descriptor } = parseVue(source, { filename: path })
    for (const b of [descriptor.script, descriptor.scriptSetup]) {
      if (b) scanScript(b.content, b.loc.start.offset, b.lang ?? 'js', add)
    }
    for (const b of descriptor.styles) style(b.content, b.loc.start.offset)
    const expr = (part, mode) => {
      if (!part) return
      const { source: raw, start } = part.loc
      if (mode !== undefined && raw.includes('&')) {
        const { content, positions } = decodeExpression(raw, mode)
        scanScript(content, start.offset, 'ts', add, positions)
      } else scanScript(raw, start.offset, 'ts', add)
    }
    const walkTemplate = (node) => {
      if (node.type === 3) add(node.loc.start.offset, node.loc.end.offset)
      if (node.type === 5) expr(node.content, DecodingMode.Legacy)
      for (const prop of node.props ?? []) {
        if (prop.type !== 7) continue
        expr(prop.exp, DecodingMode.Attribute)
        if (prop.arg?.isStatic === false) expr(prop.arg)
      }
      for (const child of node.children ?? []) if (typeof child === 'object') walkTemplate(child)
    }
    if (descriptor.template?.ast) walkTemplate(descriptor.template.ast)
    const blocks = [descriptor.template, descriptor.script, descriptor.scriptSetup, ...descriptor.styles, ...descriptor.customBlocks].filter(Boolean)
    const walkTop = (node) => {
      if (node.nodeName === '#comment') {
        const { startOffset, endOffset } = node.sourceCodeLocation
        if (!blocks.some(({ loc }) => startOffset >= loc.start.offset && endOffset <= loc.end.offset)) add(startOffset, endOffset)
      }
      for (const child of node.childNodes ?? []) walkTop(child)
    }
    walkTop(parseHtml(source, { sourceCodeLocationInfo: true }))
  } else if (ext === '.html') {
    const markup = path.startsWith('apps/flock_control/')
      ? source.replace(/{#[\s\S]*?#}|{%[\s\S]*?%}|{{[\s\S]*?}}/g, (tag, start) => {
          if (tag.startsWith('{#')) add(start, start + tag.length)
          const blank = tag.replace(/[^\r\n]/g, ' ')
          return tag.startsWith('{{') ? '0' + blank.slice(1) : blank
        })
      : source
    html(parseHtml(markup, { sourceCodeLocationInfo: true }), markup)
  } else if (ext === '.css') style(source, 0)
  else scanScript(source, 0, ext.slice(1), add)
  return comments.sort((a, b) => a[0] - b[0])
}

const ALLOWED_DIRECTIVE = /^(?:SAFETY:\s*\S|@ts-(?:expect-error|ignore|check|nocheck)\b|(?:eslint|oxlint)-(?:disable(?:-line|-next-line)?|enable)\b|(?:eslint|oxlint)\s|biome-ignore\b|prettier-ignore\b|[#@]__PURE__\b|@vite-ignore\b|[#@]\s*sourceMappingURL=)/
const ALLOWED_PY = /^(?:type:\s|noqa\b|fmt:|isort:|coding[:=]|(?:begin|end): auto-generated types$|This code is auto-generated\.)/
const ALLOWED_JSDOC = /(?:^|\n)\s*\/?\*+\s*@(?:type|param|returns?|typedef|template|satisfies|implements|extends|overload|this|import|enum|constructor|deprecated)\b/

function requiredComment(path, start, text) {
  if (start === 1 && text.startsWith('#!')) return true
  if (/^<!--\s*(?:\[if\b|<!\[endif\]|\[endif\]|app-html\b|app-head\b|preload-links\b)/i.test(text)) return true
  if (text.startsWith('/*!') || /@license\b|SPDX-License-Identifier:/.test(text)) return true
  const body = text.replace(/^(?:\/\/|#|\/\*+)[ \t]*/, '')
  if (/^(?:Copyright \(c\) |(?:For license information, please see|See) (?:license\.txt|LICENSE))/.test(body)) return true
  if (start === 1 && /^Generated from .*\. Do not edit\.$/.test(body)) return true
  if (path.endsWith('.py')) return ALLOWED_PY.test(body)
  if (/^\/\/\/\s*<reference\s/.test(text)) return true
  if (start <= 2 && /^@vitest-environment\b/.test(body)) return true
  if (ALLOWED_DIRECTIVE.test(body)) return true
  return text.startsWith('/**') && ALLOWED_JSDOC.test(text)
}

const [mode, ...requestedPaths] = process.argv.slice(2)
if ((mode !== 'inventory' && mode !== 'check') || (mode === 'inventory' && requestedPaths.length)) {
  console.error('Usage: node .github/scripts/comment-policy.mjs inventory | check [paths...]')
  process.exit(2)
}

const candidates = requestedPaths.length
  ? requestedPaths
  : execFileSync('git', ['ls-files', '-z', '--cached'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\0')
const currentFiles = [...new Set(candidates)].filter(supported).flatMap((p) => {
  try { return [[p, readFileSync(p, 'utf8')]] } catch (err) { if (err.code === 'ENOENT') return []; throw err }
})

const python = pythonComments(currentFiles.filter(([p]) => p.endsWith('.py')))
for (const [path, source] of currentFiles) {
  let comments
  try { comments = python[path] ?? scan(path, source) } catch (err) { throw new Error(`${path}: ${err.message}`, { cause: err }) }
  for (const [start, end, text, standalone] of comments) {
    if (mode === 'inventory') console.log(JSON.stringify({ path, start, end, text, standalone }))
    else if (!requiredComment(path, start, text)) {
      console.error(`${path}:${start}: ordinary code comments are prohibited`)
      process.exitCode = 1
    }
  }
}
