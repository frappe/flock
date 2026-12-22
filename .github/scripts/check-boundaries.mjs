import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix as path } from 'node:path'
import ts from 'typescript'

const ALLOWED_METERING_FROM_AUTHORITY = {
  'flock_control.authority.operations': [
    'ControlError',
    'canonical',
    'digest',
    'execute',
    'insert',
    'lock',
  ],
  'flock_control.authority.delivery': ['NO_DELIVERY_TOPICS', 'NOTICE_TOPICS'],
}

function gitFiles(...patterns) {
  return execFileSync('git', ['ls-files', '-z', '--cached', '--', ...patterns], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
}

function checkPythonBoundaries(files) {
  if (!files.length) return []
  const payload = {
    allowed: ALLOWED_METERING_FROM_AUTHORITY,
    files: files.map((file) => [file, readFileSync(file, 'utf8')]),
  }
  const script = `
import ast
import json
import pathlib
import sys

PREFIX = "apps/flock_control/"
data = json.load(sys.stdin)
ALLOWED = {key: set(values) for key, values in data["allowed"].items()}
violations = []

def resolve_from(pkg_parts, module, level):
    if level == 0:
        return module or ""
    up = level - 1
    if up >= len(pkg_parts):
        return ""
    base = pkg_parts[: len(pkg_parts) - up]
    if module:
        return ".".join([*base, module])
    return ".".join(base)

for file_path, source in data["files"]:
    rel = file_path[len(PREFIX):] if file_path.startswith(PREFIX) else file_path
    if rel.startswith("flock_control/authority/"):
        zone = "authority"
    elif rel.startswith("flock_control/metering/"):
        zone = "metering"
    else:
        continue
    pkg_parts = list(pathlib.PurePosixPath(rel).parts)[:-1]
    tree = ast.parse(source, filename=file_path)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                name = alias.name
                if zone == "authority" and (name == "flock_control.metering" or name.startswith("flock_control.metering.")):
                    violations.append(f"{file_path}:{node.lineno}: authority must not import {name}")
                elif zone == "metering" and (name == "flock_control.authority" or name.startswith("flock_control.authority.")):
                    violations.append(f"{file_path}:{node.lineno}: metering must not import whole module {name}")
        elif isinstance(node, ast.ImportFrom):
            resolved = resolve_from(pkg_parts, node.module, node.level)
            for alias in node.names:
                target = f"{resolved}.{alias.name}" if resolved else alias.name
                if zone == "authority":
                    if (
                        resolved == "flock_control.metering"
                        or resolved.startswith("flock_control.metering.")
                        or target == "flock_control.metering"
                        or target.startswith("flock_control.metering.")
                    ):
                        violations.append(f"{file_path}:{node.lineno}: authority must not import {target}")
                elif zone == "metering":
                    is_auth = (
                        resolved == "flock_control.authority"
                        or resolved.startswith("flock_control.authority.")
                        or target == "flock_control.authority"
                        or target.startswith("flock_control.authority.")
                    )
                    if not is_auth:
                        continue
                    allowed = ALLOWED.get(resolved)
                    if alias.name == "*" or allowed is None or alias.name not in allowed:
                        violations.append(f"{file_path}:{node.lineno}: metering must not import {target}")

json.dump(violations, sys.stdout)
`
  return JSON.parse(
    execFileSync('python3', ['-c', script], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }),
  )
}

function checkTypeScriptBoundaries(files) {
  const violations = []
  for (const filePath of files) {
    const zone = filePath.startsWith('packages/server/src/authority/')
      ? 'authority'
      : filePath.startsWith('packages/server/src/metering/')
        ? 'metering'
        : null
    if (!zone) continue
    const forbiddenPrefix =
      zone === 'authority' ? 'packages/server/src/metering' : 'packages/server/src/authority'
    const source = readFileSync(filePath, 'utf8')
    const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true)
    const dir = path.dirname(filePath)

    const inspectSpecifier = (node, specifier) => {
      if (!specifier.startsWith('.')) return
      const resolved = path.normalize(path.join(dir, specifier))
      if (resolved === forbiddenPrefix || resolved.startsWith(`${forbiddenPrefix}/`)) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
        violations.push(`${filePath}:${line + 1}: ${zone} must not import ${specifier}`)
      }
    }

    const visit = (node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        inspectSpecifier(node, node.moduleSpecifier.text)
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        inspectSpecifier(node, node.moduleReference.expression.text)
      } else if (
        ts.isCallExpression(node) &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        inspectSpecifier(node, node.arguments[0].text)
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }
  return violations
}

const pyFiles = gitFiles(
  'apps/flock_control/flock_control/authority',
  'apps/flock_control/flock_control/metering',
).filter((file) => file.endsWith('.py'))
const tsFiles = gitFiles(
  'packages/server/src/authority',
  'packages/server/src/metering',
).filter((file) => file.endsWith('.ts'))

const violations = [
  ...checkPythonBoundaries(pyFiles),
  ...checkTypeScriptBoundaries(tsFiles),
]

if (violations.length) {
  for (const line of violations) console.error(line)
  process.exitCode = 1
}
